import {
  default as makeWASocket,
  DisconnectReason,
  useMultiFileAuthState,
  Browsers,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  areJidsSameUser,
  jidDecode,
  isJidGroup,
  getBinaryNodeChild,
  getBinaryNodeChildren,
  proto,
  type BinaryNode,
  type WASocket,
  type ConnectionState,
  type WAMessage,
  type WAMessageUpdate,
  type MessageUserReceiptUpdate,
  type CacheStore,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import pino from "pino";
import QRCode from "qrcode";
import { rm, readdir, unlink, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Wrapper de Baileys con estado en memoria para la API HTTP.
 *
 * Estados:
 *   - "starting": conectando por primera vez
 *   - "qr": esperando pareo del admin (QR vigente disponible)
 *   - "ready": logueado y operativo
 *   - "logged_out": expulsado del lado de WhatsApp (la sesión murió)
 *   - "error": fallo recuperable, va a reintentar
 *
 * Auto-clean: si recibimos `loggedOut`, borramos el directorio de credenciales
 * y reiniciamos. Esto fuerza un QR nuevo y deja todo en blanco — el admin
 * tiene que volver a parear desde /admin/whatsapp.
 */

const logger = pino({ level: process.env.LOG_LEVEL ?? "info" });

// Baileys loguea un objeto por cada stanza a nivel `info`. Con la cuenta de un
// local activo eso son ~135k líneas en 6h: rota el buffer de docker y borra la
// historia justo cuando hace falta para diagnosticar. `warn` deja los eventos
// que importan (cierres de conexión, errores de stream) y tira el resto.
const baileysLogger = pino({
  level: process.env.BAILEYS_LOG_LEVEL ?? "warn",
});

// Cuántos mensajes enviados retenemos para responder pedidos de reintento.
// Cuando un destinatario no puede descifrar (sesión desincronizada, típico en
// iOS), WhatsApp pide reenvío y baileys nos llama `getMessage(key)`. Si no lo
// tenemos cacheado, el destinatario queda en "Waiting for this message".
const SENT_CACHE_MAX = 1_000;

// El caché de enviados vive en el volumen: si solo estuviera en memoria, cada
// redeploy dejaría a los destinatarios pendientes trabados para siempre en
// "Esperando este mensaje" (no podemos reenviar lo que ya no tenemos).
const SENT_CACHE_FILE = "sent-messages.json";

// --- Retry de mensajes entrantes que no podemos descifrar -------------------
// Baileys, si no le pasás `msgRetryCounterCache`, se crea uno propio POR SOCKET
// con TTL de 1 hora. Como reconectamos seguido, el contador nunca sobrevive lo
// suficiente para alcanzar `maxMsgRetryCount`: se resetea a 0 y en `retryCount
// === 1` baileys llama a `requestPlaceholderResend`, que le pide al teléfono
// que MANDE EL MENSAJE DE NUEVO.
//
// Eso fue el bug del 1-ago-2026: 12 mensajes del sábado que el bot no pudo
// descifrar quedaron pidiéndose reenvío cada ~50 min durante tres días, y el
// cliente veía "mensajes del sábado llegando ahora". Un caché compartido entre
// sockets y con TTL largo hace que el contador realmente llegue al límite y
// baileys deje de pedir.
const MSG_RETRY_TTL_MS = 24 * 60 * 60_000;
const MSG_RETRY_MAX_ENTRIES = 5_000;
const MAX_MSG_RETRY_COUNT = 3;

// Caché del chequeo "este número tiene WhatsApp" (endpoint /exists).
//
// TTLs asimétricos a propósito: un "existe" no se vuelve falso casi nunca, y un
// "no existe" mal resuelto (corte de red, respuesta vacía) estaría rechazando
// reservas de gente real — que se auto-corrija en minutos.
const EXISTS_TTL_OK_MS = 24 * 60 * 60_000;
const EXISTS_TTL_MISS_MS = 15 * 60_000;
const EXISTS_MAX_ENTRIES = 5_000;

/**
 * `CacheStore` mínimo con TTL y tope de entradas. Evita sumar `node-cache` como
 * dependencia solo para esto.
 */
class TtlCache implements CacheStore {
  private readonly entries = new Map<string, { value: unknown; expiresAt: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number
  ) {}

  get<T>(key: string): T | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return hit.value as T;
  }

  set<T>(key: string, value: T): void {
    if (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { value, expiresAt: Date.now() + this.ttlMs });
  }

  del(key: string): void {
    this.entries.delete(key);
  }

  flushAll(): void {
    this.entries.clear();
  }
}

// --- Watchdog ---------------------------------------------------------------
// Toda la lógica de reintento cuelga del evento `connection: "close"`. Si el
// WebSocket se cuelga SIN cerrar, ese evento nunca llega y el bot queda zombie:
// proceso vivo, /health en 200, el orquestador nunca lo reinicia. Pasó el
// 28-jul-2026 (WhatsApp cortó con 503, el relogin dio 405 y el intento
// siguiente quedó colgado 38h sin emitir una sola línea de log).
//
// El supervisor es un timer independiente de los eventos de baileys: si no hay
// progreso en la ventana, recicla el socket a mano.
const SUPERVISOR_TICK_MS = 30_000;

// Sin llegar a `ready` —ni refrescar el QR, ni reintentar— en esta ventana,
// damos el socket por colgado.
const NO_PROGRESS_TIMEOUT_MS = 90_000;

// El fetch de versión de WA es un `await` en el camino crítico del arranque y
// por defecto no tiene corte. Sin esto, un fetch colgado congela el arranque.
const VERSION_FETCH_TIMEOUT_MS = 10_000;

// Tras este tiempo sin estar operativo, /health pasa a 503 para que el
// orquestador reinicie el contenedor. Es la última red: el watchdog interno
// tiene que haber resuelto mucho antes.
const UNHEALTHY_AFTER_MS = 15 * 60_000;

// Nombres de proto.WebMessageInfo.Status, para loguear la progresión de
// entrega de forma legible. Si nunca llega a DELIVERY_ACK, el destinatario
// no lo recibió (queda en "Waiting for this message").
const STATUS_NAMES = [
  "ERROR",
  "PENDING",
  "SERVER_ACK",
  "DELIVERY_ACK",
  "READ",
  "PLAYED",
] as const;

type WaVersion = [number, number, number];

function compareWaVersion(a: WaVersion, b: WaVersion): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function fetchErrorMessage(err: unknown): string {
  if (err && typeof err === "object" && "message" in err) return String(err.message);
  return String(err);
}

function statusName(status: number | null | undefined): string {
  if (typeof status !== "number") return String(status);
  return STATUS_NAMES[status] ?? String(status);
}

export type BotState = "starting" | "qr" | "ready" | "logged_out" | "error";

export type BotPublicStatus = {
  state: BotState;
  pairedNumber: string | null;
  lastError: string | null;
};

export class WhatsAppBot {
  private sock: WASocket | null = null;
  private state: BotState = "starting";
  private qrDataUrl: string | null = null;
  private pairedNumber: string | null = null;
  private lastError: string | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private starting = false;
  // messageId -> contenido proto, para responder pedidos de reintento.
  private readonly sentMessages = new Map<string, proto.IMessage>();
  private sentCacheLoaded = false;
  // Serializa los flush a disco: dos envíos concurrentes no deben pisarse.
  private sentCacheFlush: Promise<void> = Promise.resolve();

  // Compartido entre TODOS los sockets a propósito — ver MSG_RETRY_TTL_MS.
  private readonly msgRetryCounterCache = new TtlCache(
    MSG_RETRY_TTL_MS,
    MSG_RETRY_MAX_ENTRIES
  );

  // Última versión de WA resuelta con éxito. Si en un reintento fallan los dos
  // fetch, seguimos con esta en vez de caer al default hardcodeado de Baileys
  // (que es justo la que da 405).
  private lastWaVersion: WaVersion | undefined;

  // JIDs de la propia cuenta (teléfono + LID). Los mensajes que llegan desde
  // acá son el eco multi-dispositivo de los chats que Hugo maneja a mano: el
  // bot no los usa para nada y no puede descifrarlos.
  private selfJids: string[] = [];

  // Reenvíos ya hechos por `<msgId>:<dispositivo>` en el chat propio. Tope para
  // no entrar en loop si el teléfono sigue sin poder descifrar (ver
  // handleSelfChatRetry).
  private readonly selfRetryCounts = new TtlCache(
    MSG_RETRY_TTL_MS,
    MSG_RETRY_MAX_ENTRIES
  );

  // Users (teléfono o LID) cuya sesión Signal dio evidencia de estar rancia,
  // porque pidieron reenvío de un mensaje nuestro. Se limpia su sesión en el
  // próximo envío y se los saca del set. En memoria a propósito: tras un
  // restart el mecanismo se re-arma solo con el primer pedido de reenvío, y el
  // caché persistido cubre ese mensaje mientras tanto.
  private readonly staleSessions = new Set<string>();

  // Resultado de `onWhatsApp` por número, para el endpoint /exists. Sin caché,
  // una oleada de reservas se traduce 1:1 en consultas al directorio de
  // WhatsApp desde una cuenta no oficial, que es justo como te ganás un ban.
  private readonly existsCacheOk = new TtlCache(
    EXISTS_TTL_OK_MS,
    EXISTS_MAX_ENTRIES
  );
  private readonly existsCacheMiss = new TtlCache(
    EXISTS_TTL_MISS_MS,
    EXISTS_MAX_ENTRIES
  );

  // Historias ackeadas desde el arranque (ver ackStatusStanza). Sale en el log
  // de cada cierre de conexión: si queda en 0 y vuelven los cortes cada 50 min,
  // el ack dejó de alcanzar.
  private statusAcks = 0;
  private statusAckLoggedGen = -1;

  // --- Watchdog ---
  private supervisorTimer: NodeJS.Timeout | null = null;
  // Última señal de vida de la conexión: arranque, QR, open o close. NO se
  // actualiza sola con el paso del tiempo — si se congela, el supervisor actúa.
  private lastProgressAt = Date.now();
  private readonly bootedAt = Date.now();
  private lastReadyAt: number | null = null;
  // Invalida los handlers de sockets viejos. Un socket reciclado puede seguir
  // emitiendo eventos; sin esto pisaría el estado del socket nuevo.
  private generation = 0;
  private recycling = false;

  constructor(private readonly authDir: string) {}

  private markProgress(): void {
    this.lastProgressAt = Date.now();
  }

  /**
   * Registra los JIDs propios (teléfono y LID). WhatsApp direcciona con los dos
   * de forma intercambiable, así que hay que reconocer ambos para filtrar el
   * eco multi-dispositivo.
   */
  private rememberSelfJids(...jids: (string | null | undefined)[]): void {
    for (const jid of jids) {
      if (!jid) continue;
      if (this.selfJids.some((known) => areJidsSameUser(known, jid))) continue;
      this.selfJids.push(jid);
    }
  }

  private isSelfJid(jid: string | undefined): boolean {
    if (!jid) return false;
    return this.selfJids.some((self) => areJidsSameUser(self, jid));
  }

  async start(): Promise<void> {
    this.startSupervisor();
    if (this.starting) {
      logger.warn("start() llamado mientras ya estaba arrancando — ignoro");
      return;
    }
    this.starting = true;
    this.markProgress();
    try {
      await this._startInternal();
    } finally {
      this.starting = false;
    }
  }

  private async _startInternal(): Promise<void> {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    // Todo handler de este socket queda atado a esta generación: si el
    // watchdog lo recicla, sus eventos tardíos se descartan.
    const gen = ++this.generation;

    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);

    // El caché de enviados vive en el mismo dir que las credenciales, así que
    // se carga (y se borra en el logout) junto con ellas.
    await this.loadSentCache();

    // Antes de que el socket abra ya sabemos quiénes somos: hace falta para
    // que `shouldIgnoreJid` filtre desde la primera stanza, no recién en
    // `connection: "open"`.
    this.rememberSelfJids(state.creds.me?.id, state.creds.me?.lid);

    // La versión de WhatsApp Web cambia seguido; si mandamos una vieja los
    // servidores rechazan el handshake con 405 (y como es antes del QR, el bot
    // queda en loop de reconexión sin forma de re-parear).
    //
    // Fuente primaria: `client_revision` de web.whatsapp.com/sw.js, la versión
    // que WhatsApp sirve HOY. NO usar fetchLatestBaileysVersion como primaria:
    // lee un JSON del branch `master` de Baileys, que es la rama 7.x y ya no lo
    // actualiza para 6.x. El 30-nov-2026 seguía devolviendo 1043857760 (la de
    // julio) con `isLatest: true` mientras WA ya pedía 1056670190 → 11h de 405.
    const waVersion = await this.resolveWaVersion();

    const sock = makeWASocket({
      auth: state,
      version: waVersion,
      printQRInTerminal: false,
      browser: Browsers.macOS("HLstudio-Bot"),
      logger: baileysLogger.child({ mod: "baileys" }) as unknown as pino.Logger,
      generateHighQualityLinkPreview: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      // Compartido entre sockets: sin esto el contador se resetea en cada
      // reconexión y el bot le pide al teléfono que reenvíe los mismos
      // mensajes para siempre.
      msgRetryCounterCache: this.msgRetryCounterCache,
      maxMsgRetryCount: MAX_MSG_RETRY_COUNT,
      // El bot es solo de salida: lo que manda la cuenta desde el teléfono nos
      // llega igual por el eco multi-dispositivo, no lo usamos, y no siempre
      // podemos descifrarlo. Baileys ackea estas stanzas y corta antes de
      // intentar descifrar, así que la cola offline drena en vez de repetirse.
      //
      // Filtramos SOLO la cuenta propia: los JIDs de terceros tienen que seguir
      // pasando o perdemos los acuses de entrega, que son la única señal de si
      // al cliente le llegó el mensaje.
      shouldIgnoreJid: (jid) => this.isSelfJid(jid),
      // Reenvío en respuesta a "retry receipts". Sin esto, un destinatario que
      // no pudo descifrar queda trabado en "Waiting for this message".
      getMessage: async (key) => {
        const id = key?.id;
        const found = id ? this.sentMessages.get(id) : undefined;
        // Si nos llaman acá es porque el destinatario no pudo descifrar y pidió
        // reenvío: señal directa del problema "Waiting for this message". Es
        // también la ÚNICA evidencia confiable de que la sesión con ese
        // contacto quedó rancia, así que la anotamos para limpiarla en el
        // próximo envío (ver sendText).
        //
        // `remoteJid` es el CHAT, no quien pide. Si pide un dispositivo de la
        // propia cuenta (la copia que le llega a Hugo de cada mensaje), la
        // sesión con el cliente no tiene nada que ver: marcarla borraba
        // sesiones sanas en más de la mitad de los envíos (nov-2026).
        const pedidoPropio = this.isSelfJid(key?.participant ?? undefined);
        const staleUser = pedidoPropio
          ? undefined
          : jidDecode(key?.remoteJid ?? undefined)?.user;
        if (staleUser) this.staleSessions.add(staleUser);
        logger.info(
          {
            msgId: id,
            remoteJid: key?.remoteJid,
            participant: key?.participant,
            pedidoPropio,
            cacheHit: Boolean(found),
            marcadoRancio: Boolean(staleUser),
          },
          "[wa] retry: getMessage solicitado"
        );
        return found ?? undefined;
      },
    });

    this.sock = sock;
    this.markProgress();

    sock.ev.on("creds.update", async () => {
      // Un socket reciclado escribiendo creds pisaría las del socket vigente.
      if (gen !== this.generation) return;
      await saveCreds();
    });

    sock.ev.on("connection.update", async (update: Partial<ConnectionState>) => {
      if (gen !== this.generation) return;
      // Cualquier evento de conexión cuenta como señal de vida, incluso un
      // error: significa que el socket sigue respondiendo.
      this.markProgress();

      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          this.qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, scale: 6 });
          this.state = "qr";
          this.lastError = null;
          logger.info("QR generado, esperando pareo");
        } catch (err) {
          logger.error({ err }, "no se pudo codificar QR a dataURL");
        }
      }

      if (connection === "open") {
        this.state = "ready";
        this.qrDataUrl = null;
        this.lastError = null;
        this.lastReadyAt = Date.now();
        const me = sock.user?.id;
        this.pairedNumber = me ? me.split(":")[0] ?? null : null;
        this.rememberSelfJids(me, sock.user?.lid);
        logger.info(
          { user: this.pairedNumber, selfJids: this.selfJids },
          "WhatsApp pareado y listo"
        );
      }

      if (connection === "close") {
        const err = lastDisconnect?.error as Boom | undefined;
        const code = err?.output?.statusCode;
        const isLoggedOut = code === DisconnectReason.loggedOut;
        const isReplaced = code === DisconnectReason.connectionReplaced;
        const msg = err?.message ?? "desconocido";
        logger.warn(
          { code, isLoggedOut, isReplaced, msg, statusAcks: this.statusAcks },
          "conexion cerrada"
        );

        this.qrDataUrl = null;

        if (isLoggedOut) {
          this.state = "logged_out";
          this.lastError = "sesion expulsada, requiere re-pairing";
          logger.warn("[wa] sesion expulsada, requiere re-pairing");
          // Limpiar AUTH_DIR para que el próximo start() muestre QR nuevo.
          // Arrastra el caché de enviados, que vive adentro: los mensajes de
          // la sesión vieja no se pueden reenviar en la sesión nueva.
          this.sentMessages.clear();
          this.sentCacheLoaded = false;
          this.selfJids = [];
          this.staleSessions.clear();
          this.msgRetryCounterCache.flushAll();
          try {
            await rm(this.authDir, { recursive: true, force: true });
            logger.info({ dir: this.authDir }, "AUTH_DIR limpiado");
          } catch (rmErr) {
            logger.error({ err: rmErr }, "no se pudo limpiar AUTH_DIR");
          }
          // Reintentar después de un tick para mostrar QR de nuevo.
          this.scheduleReconnect(2_000);
        } else if (isReplaced) {
          // conflict (440): OTRA conexión tomó la sesión con las mismas
          // credenciales. Casi siempre = dos instancias del bot corriendo
          // contra el mismo AUTH_DIR (deploy solapado / réplica duplicada), o
          // el número abierto en otro WhatsApp Web. Reconectar a los 5s genera
          // un ping-pong infinito que CORROMPE el cifrado (de ahí los
          // "Waiting for this message"). Backoff largo para no pelear la sesión.
          this.state = "error";
          this.lastError =
            "conflict (440): otra instancia tomo la conexion. Verificar que NO haya dos bots con el mismo AUTH_DIR.";
          logger.error(
            "[wa] conflict/replaced (440): otra sesion tomo la conexion. " +
              "Probablemente hay DOS instancias del bot con las mismas credenciales. " +
              "Backoff 60s para no perpetuar el ping-pong."
          );
          this.scheduleReconnect(60_000);
        } else {
          // Reintento estándar con backoff suave.
          this.state = "error";
          this.lastError = `conexion caida (${code}): ${msg}`;
          this.scheduleReconnect(5_000);
        }
      }
    });

    // Pedidos de reenvío del chat propio ("Tú"): Baileys los descarta por
    // `shouldIgnoreJid`, así que los atendemos acá. Escucha la stanza cruda en
    // paralelo al handler de Baileys, que igual la ackea.
    sock.ws.on("CB:receipt", (node: BinaryNode) => {
      if (gen !== this.generation) return;
      this.logRetryReceipt(node);
      void this.handleSelfChatRetry(sock, node);
    });

    // Historias de los contactos: Baileys 6.7.24 no conoce el tag `<status>` y
    // lo deja sin ackear, lo que traba toda la cola entrante (ver ackStatusStanza).
    sock.ws.on("CB:status", (node: BinaryNode) => {
      if (gen !== this.generation) return;
      void this.ackStatusStanza(sock, node);
    });

    // No usamos los mensajes entrantes, pero registramos el handler para que
    // baileys no buffer-ee indefinidamente.
    sock.ev.on("messages.upsert", (m: { messages: WAMessage[] }) => {
      // No-op intencional. Si se quiere agregar respuestas automáticas, va acá.
      logger.debug({ count: m.messages.length }, "messages.upsert");
    });

    // Progresión de estado de los mensajes que mandamos. Es el indicador más
    // directo: si un mensaje no pasa de SERVER_ACK a DELIVERY_ACK, el
    // destinatario no lo recibió (se quedó en "Waiting for this message").
    sock.ev.on("messages.update", (updates: WAMessageUpdate[]) => {
      for (const u of updates) {
        if (typeof u.update?.status !== "number") continue;
        logger.info(
          {
            msgId: u.key?.id,
            remoteJid: u.key?.remoteJid,
            status: statusName(u.update?.status),
          },
          "[wa] messages.update"
        );
      }
    });

    // Recibos de entrega/lectura por destinatario.
    sock.ev.on("message-receipt.update", (updates: MessageUserReceiptUpdate[]) => {
      for (const u of updates) {
        logger.info(
          {
            msgId: u.key?.id,
            remoteJid: u.key?.remoteJid,
            userJid: u.receipt?.userJid,
            delivered: Boolean(u.receipt?.receiptTimestamp),
            read: Boolean(u.receipt?.readTimestamp),
          },
          "[wa] message-receipt.update"
        );
      }
    });
  }

  /**
   * Ackea las historias (estados) de los contactos de la cuenta, sin leerlas.
   *
   * WhatsApp dejó de mandarlas como `<message from="status@broadcast">` y pasó
   * a un stanza propio, `<status>`. Baileys 6.7.24 no tiene handler para ese
   * tag: no lo ackea, y el server entrega EN ORDEN — hasta que no recibe el ack
   * no manda nada de lo que viene atrás, ni la cola offline ni lo que llega en
   * vivo. A los 50 min exactos corta con `stream:error` nombrando el stanza que
   * quedó esperando (`<ack class="status" type="media|text" id=…>`), el bot
   * reconecta, drena dos o tres stanzas y se traba en la historia siguiente.
   *
   * Lo que quedaba atrás eran los pedidos de reenvío de los clientes: llegaban
   * con ~22h de atraso (dic-2026), y mientras tanto el cliente veía "Esperando
   * este mensaje". El bot parecía sano — `ready`, /health 200, los envíos
   * salían — porque de salida y por IQ andaba todo; estaba sordo, no mudo.
   *
   * Misma forma que arma Baileys 7 (`buildAckStanza`), que sí trae el handler.
   * Solo ack, sin acuse de lectura ni descifrado: el bot es de salida y las
   * historias no le sirven. Si se sube a Baileys 7.x esto sobra — sacarlo, o se
   * ackea dos veces.
   */
  private async ackStatusStanza(sock: WASocket, node: BinaryNode): Promise<void> {
    const { attrs } = node;
    if (!attrs.id || !attrs.from) {
      logger.warn({ attrs }, "[wa] status sin id/from, no se puede ackear");
      return;
    }
    const ack: BinaryNode = {
      tag: "ack",
      attrs: { id: attrs.id, to: attrs.from, class: node.tag },
    };
    if (attrs.participant) ack.attrs.participant = attrs.participant;
    if (attrs.recipient) ack.attrs.recipient = attrs.recipient;
    if (attrs.type) ack.attrs.type = attrs.type;

    try {
      await sock.sendNode(ack);
      this.statusAcks++;
      // Uno por conexión a `info` como prueba de vida del fix; el resto a
      // `debug`, que una cuenta con muchos contactos recibe cientos por día.
      const first = this.statusAckLoggedGen !== this.generation;
      if (first) this.statusAckLoggedGen = this.generation;
      logger[first ? "info" : "debug"](
        { msgId: attrs.id, type: attrs.type, total: this.statusAcks },
        "[wa] status ackeado"
      );
    } catch (err) {
      logger.warn({ msgId: attrs.id, err }, "[wa] no se pudo ackear el status");
    }
  }

  /**
   * Deja registro de cada pedido de reenvío tal como llega, antes de que
   * Baileys lo procese. Es la única forma de saber QUÉ dispositivo no pudo
   * descifrar: `getMessage` solo ve el chat, y en el chat propio ni se llama.
   */
  private logRetryReceipt(node: BinaryNode): void {
    const { attrs } = node;
    if (attrs.type !== "retry") return;
    const pide = attrs.participant || attrs.from;
    logger.info(
      {
        msgId: attrs.id,
        from: attrs.from,
        participant: attrs.participant,
        recipient: attrs.recipient,
        pedidoPropio: this.isSelfJid(pide),
        retry: getBinaryNodeChild(node, "retry")?.attrs,
        traeClaves: Boolean(getBinaryNodeChild(node, "keys")),
      },
      "[wa] retry recibido"
    );
  }

  /**
   * Responde los pedidos de reenvío de los mensajes que el bot se manda a sí
   * mismo (avisos y confirmaciones de Hugo, que es el número pareado).
   *
   * `shouldIgnoreJid` filtra la cuenta propia y `handleReceipt` de Baileys usa
   * el mismo predicado: ackea el recibo y corta ANTES de mirar si es un
   * `retry`. En el resto de los chats el reenvío anda; en el chat "Tú" el
   * teléfono pedía reenvío, nadie contestaba y el mensaje quedaba para siempre
   * en "Esperando el mensaje" (28-oct-2026: cero acuses en 405 envíos a sí
   * mismo, ni siquiera de los que Hugo sí llegó a leer).
   *
   * Replica `sendMessagesAgain` de Baileys 6.7.24 (no lo exporta): fuerza
   * sesión nueva con el dispositivo que pidió y le re-releva el mensaje.
   */
  private async handleSelfChatRetry(sock: WASocket, node: BinaryNode): Promise<void> {
    const { attrs } = node;
    if (attrs.type !== "retry") return;

    // Mismo cálculo de remoteJid que `handleReceipt`: solo nos toca lo que
    // Baileys descarta, el resto lo reenvía él.
    const participant = attrs.participant || attrs.from;
    if (!participant) return;
    const fromSelf = this.isSelfJid(participant);
    const remoteJid = !fromSelf || isJidGroup(attrs.from) ? attrs.from : attrs.recipient;
    if (!remoteJid || !this.isSelfJid(remoteJid)) return;

    const ids = [attrs.id];
    if (Array.isArray(node.content)) {
      const items = getBinaryNodeChildren(node.content[0], "item");
      ids.push(...items.map((i) => i.attrs.id));
    }
    const retryNode = getBinaryNodeChild(node, "retry");

    try {
      // Sin dispositivo = el teléfono principal: se reenvía a todos los
      // dispositivos, como hace Baileys.
      const sendToAll = !jidDecode(participant)?.device;
      await sock.assertSessions([participant], true);

      for (const id of ids) {
        if (!id) continue;
        const msg = this.sentMessages.get(id);
        const countKey = `${id}:${participant}`;
        const count = this.selfRetryCounts.get<number>(countKey) ?? 0;
        if (!msg || count >= MAX_MSG_RETRY_COUNT) {
          logger.info(
            { msgId: id, participant, cacheHit: Boolean(msg), count },
            "[wa] retry del chat propio, no se reenvía"
          );
          continue;
        }
        this.selfRetryCounts.set(countKey, count + 1);
        await sock.relayMessage(
          remoteJid,
          msg,
          sendToAll
            ? { messageId: id, useUserDevicesCache: false }
            : {
                messageId: id,
                participant: { jid: participant, count: Number(retryNode?.attrs.count ?? 1) },
              }
        );
        logger.info(
          { msgId: id, participant, sendToAll, intento: count + 1 },
          "[wa] retry del chat propio, reenviado"
        );
      }
    } catch (err) {
      logger.warn({ ids, participant, err }, "[wa] retry del chat propio fallo");
    }
  }

  /**
   * Versión de WA Web para el handshake. Consulta las dos fuentes en paralelo
   * y se queda con la más nueva (incluida la última que anduvo): una fuente
   * rancia o caída no puede hacernos retroceder a una versión que da 405.
   */
  private async resolveWaVersion(): Promise<WaVersion | undefined> {
    const opts = { timeout: VERSION_FETCH_TIMEOUT_MS };
    const [web, json] = await Promise.all([
      fetchLatestWaWebVersion(opts),
      fetchLatestBaileysVersion(opts),
    ]);

    const candidates: WaVersion[] = [];
    if (web.isLatest) candidates.push(web.version as WaVersion);
    if (json.isLatest) candidates.push(json.version as WaVersion);
    if (this.lastWaVersion) candidates.push(this.lastWaVersion);

    if (candidates.length === 0) {
      logger.warn(
        { webErr: fetchErrorMessage(web.error), jsonErr: fetchErrorMessage(json.error) },
        "no se pudo resolver la version de WA, usando default de baileys"
      );
      return undefined;
    }

    const best = candidates.reduce((a, b) => (compareWaVersion(a, b) >= 0 ? a : b));
    this.lastWaVersion = best;
    logger.info(
      {
        version: best,
        waWeb: web.isLatest ? web.version : `error: ${fetchErrorMessage(web.error)}`,
        baileysJson: json.isLatest ? json.version : `error: ${fetchErrorMessage(json.error)}`,
      },
      "wa version resuelta"
    );
    return best;
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      this.markProgress();
      logger.info("reintentando conexion...");
      try {
        await this.start();
      } catch (err) {
        logger.error({ err }, "fallo el reintento de conexion");
        this.state = "error";
        this.lastError = err instanceof Error ? err.message : String(err);
        this.scheduleReconnect(10_000);
      }
    }, delayMs);
  }

  /**
   * Timer independiente de los eventos de baileys. Es lo único que puede
   * rescatar al bot cuando el socket se cuelga sin emitir `close` — el modo de
   * falla que lo dejó 38h mudo el 28-jul-2026.
   */
  private startSupervisor(): void {
    if (this.supervisorTimer) return;
    this.supervisorTimer = setInterval(() => {
      void this.supervisorTick();
    }, SUPERVISOR_TICK_MS);
    // No debe mantener vivo el proceso por sí solo.
    this.supervisorTimer.unref?.();
    logger.info(
      { tickMs: SUPERVISOR_TICK_MS, timeoutMs: NO_PROGRESS_TIMEOUT_MS },
      "[wa] watchdog activo"
    );
  }

  private async supervisorTick(): Promise<void> {
    // Un reciclo puede tardar más que el tick; sin esto se pisarían.
    if (this.recycling) return;
    if (this.state === "ready") return;

    // `qr` refresca cada ~20s mientras el QR está vigente, así que sigue
    // marcando progreso: esperar a que un humano escanee no dispara el reciclo.
    const idleMs = Date.now() - this.lastProgressAt;
    if (idleMs < NO_PROGRESS_TIMEOUT_MS) return;

    logger.error(
      { state: this.state, idleMs, starting: this.starting },
      "[wa] watchdog: sin progreso, reciclando socket"
    );
    await this.forceRecycle();
  }

  /**
   * Descarta el socket actual y arranca uno nuevo, sin depender de que baileys
   * emita nada. Best-effort en cada paso: el socket puede estar en cualquier
   * estado, incluido a medio abrir.
   */
  private async forceRecycle(): Promise<void> {
    this.recycling = true;
    try {
      await this._forceRecycle();
    } finally {
      this.recycling = false;
    }
  }

  private async _forceRecycle(): Promise<void> {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    // Invalida los handlers del socket viejo antes de tocarlo.
    this.generation++;
    const dead = this.sock;
    this.sock = null;

    try {
      dead?.end(new Error("watchdog: socket sin progreso"));
    } catch (err) {
      logger.warn({ err }, "[wa] watchdog: fallo al cerrar el socket viejo");
    }
    try {
      dead?.ws?.close();
    } catch {
      // ya estaba cerrado o nunca llegó a abrir
    }

    // Si `_startInternal` nunca resolvió, `starting` quedó trabado en true y
    // todo `start()` posterior sería un no-op. Lo destrabamos a mano.
    this.starting = false;
    this.markProgress();

    try {
      await this.start();
    } catch (err) {
      logger.error({ err }, "[wa] watchdog: fallo el restart, reintento en 10s");
      this.state = "error";
      this.lastError = err instanceof Error ? err.message : String(err);
      this.scheduleReconnect(10_000);
    }
  }

  getStatus(): BotPublicStatus {
    return {
      state: this.state,
      pairedNumber: this.pairedNumber,
      lastError: this.lastError,
    };
  }

  /**
   * Salud para el healthcheck del orquestador. Reporta 200 mientras el bot
   * pueda recuperarse solo; recién marca unhealthy cuando lleva
   * `UNHEALTHY_AFTER_MS` sin operar, para que Coolify reinicie el contenedor.
   *
   * `qr` nunca es unhealthy: ahí esperamos a que un humano escanee, puede
   * tardar horas y reiniciar borraría el QR vigente.
   */
  getHealth(): { ok: boolean; state: BotState; downMs: number } {
    const downMs =
      this.state === "ready" ? 0 : Date.now() - (this.lastReadyAt ?? this.bootedAt);
    const ok =
      this.state === "ready" || this.state === "qr" || downMs < UNHEALTHY_AFTER_MS;
    return { ok, state: this.state, downMs };
  }

  getQrDataUrl(): string | null {
    return this.qrDataUrl;
  }

  isReady(): boolean {
    return this.state === "ready" && this.sock !== null;
  }

  /**
   * ¿Este número tiene cuenta de WhatsApp?
   *
   * Consulta al directorio, no manda ningún mensaje: el que reserva de verdad
   * no percibe fricción, y un número inventado se cae acá.
   *
   * Devuelve `unknown: true` cuando no se pudo determinar — bot no pareado,
   * error de red, respuesta vacía. El caller NUNCA debe tratar eso como "no
   * existe": ante la duda conviene dejar pasar la reserva, porque rechazar
   * clientes reales cuesta más caro que dejar entrar algún turno falso.
   */
  async numberExists(
    to: string
  ): Promise<
    | { ok: true; exists: boolean; cached: boolean }
    | { ok: false; unknown: true; error: string }
  > {
    const digits = to.replace(/^\+/, "").replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 15) {
      // Fuera de rango E.164 no es "indeterminado": es inválido y punto.
      return { ok: true, exists: false, cached: false };
    }

    if (this.existsCacheOk.get<boolean>(digits) === true) {
      return { ok: true, exists: true, cached: true };
    }
    if (this.existsCacheMiss.get<boolean>(digits) === false) {
      return { ok: true, exists: false, cached: true };
    }

    if (!this.isReady() || !this.sock) {
      return { ok: false, unknown: true, error: "bot no esta pareado" };
    }

    try {
      const results = await this.sock.onWhatsApp(`${digits}@s.whatsapp.net`);
      // `onWhatsApp` devuelve [] para números sin cuenta. Un undefined, en
      // cambio, es la librería sin respuesta: indeterminado, no negativo.
      if (results === undefined) {
        return { ok: false, unknown: true, error: "onWhatsApp sin respuesta" };
      }

      const exists = results[0]?.exists === true;
      if (exists) this.existsCacheOk.set(digits, true);
      else this.existsCacheMiss.set(digits, false);

      logger.info({ to: digits, exists }, "[wa] chequeo de existencia");
      return { ok: true, exists, cached: false };
    } catch (err) {
      logger.warn({ to: digits, err }, "[wa] chequeo de existencia fallo");
      return {
        ok: false,
        unknown: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Borra los archivos de sesión Signal del destinatario en AUTH_DIR, forzando
   * una renegociación fresca en el próximo envío. Es la mitigación al bug
   * "Waiting for this message": la sesión de cifrado se vuelve rancia (sobre
   * todo contra iOS) y el destinatario no puede descifrar.
   *
   * Solo toca `session-<user>.<device>.json` de los users dados — NO creds,
   * prekeys, app-state ni sender-keys. Best-effort: loguea y nunca tira.
   *
   * Recibe VARIOS users porque WhatsApp migró a direccionamiento LID: la sesión
   * del mismo contacto puede estar guardada bajo el teléfono (`549…`) o bajo su
   * LID (`91740…`), según cómo se haya resuelto el JID al enviar. Borrar solo
   * uno de los dos dejaba intacta justo la sesión que se iba a usar, que es por
   * qué esta mitigación venía sin efecto.
   */
  private async resetSession(users: string[]): Promise<number> {
    const prefixes = [...new Set(users.filter(Boolean))].map(
      (u) => `session-${u}.`
    );
    if (prefixes.length === 0) return 0;

    let deleted = 0;
    try {
      // Un solo readdir para todos los prefijos: el AUTH_DIR tiene miles de
      // archivos y esto corre en el camino crítico de cada envío.
      const files = await readdir(this.authDir);
      for (const f of files) {
        if (!f.endsWith(".json")) continue;
        if (!prefixes.some((p) => f.startsWith(p))) continue;
        try {
          await unlink(join(this.authDir, f));
          deleted++;
        } catch {
          // ya no está / carrera con otro envío — ignorar
        }
      }
    } catch (err) {
      logger.warn({ users, err }, "[wa] resetSession: no se pudo leer AUTH_DIR");
      return 0;
    }
    if (deleted > 0) {
      logger.info({ users, deleted }, "[wa] sesión limpiada, renegocia en el envío");
    }
    return deleted;
  }

  /**
   * Se manda un mensaje a sí mismo (al número pareado por QR).
   *
   * Lo usa la app para avisarle al dueño de eventos que no tienen destinatario
   * natural — por ejemplo, un intento de reserva rechazado por validación: el
   * que lo provocó no debe enterarse de nada, pero el dueño sí.
   *
   * Resuelve el destinatario acá adentro en vez de que lo pase el caller: el
   * bot es el único que sabe con qué número está pareado, y si se re-parea con
   * otro teléfono esto sigue andando sin tocar la app.
   */
  async sendToSelf(
    text: string
  ): Promise<{ ok: true; messageId: string | null } | { ok: false; error: string }> {
    if (!this.pairedNumber) {
      return { ok: false, error: "bot sin numero pareado" };
    }
    return this.sendText(this.pairedNumber, text);
  }

  /** Reset manual de sesión por número (para el endpoint /reset-session). */
  async resetSessionFor(
    to: string
  ): Promise<{ ok: true; deleted: number } | { ok: false; error: string }> {
    const digits = to.replace(/^\+/, "").replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 15) {
      return { ok: false, error: `numero invalido: ${to}` };
    }
    return { ok: true, deleted: await this.resetSession([digits]) };
  }

  // --- Caché de mensajes enviados (persistente) ------------------------------
  //
  // Se guarda como protobuf en base64: `JSON.stringify` de un `proto.IMessage`
  // convierte los Buffer en `{type:"Buffer",data:[…]}` y al releerlo baileys ya
  // no lo puede reenviar.

  private sentCachePath(): string {
    return join(this.authDir, SENT_CACHE_FILE);
  }

  private async loadSentCache(): Promise<void> {
    if (this.sentCacheLoaded) return;
    this.sentCacheLoaded = true;
    try {
      const raw = await readFile(this.sentCachePath(), "utf8");
      const parsed = JSON.parse(raw) as Record<string, string>;
      for (const [id, b64] of Object.entries(parsed)) {
        try {
          this.sentMessages.set(id, proto.Message.decode(Buffer.from(b64, "base64")));
        } catch {
          // entrada corrupta — la salteamos, no vale tirar todo el caché
        }
      }
      logger.info({ count: this.sentMessages.size }, "[wa] caché de enviados cargado");
    } catch {
      // no existe todavía (primer arranque / post-logout) — arrancamos vacío
    }
  }

  private persistSentCache(): void {
    // Encadenado: los envíos son concurrentes y dos writes solapados dejarían
    // el archivo a medio escribir.
    this.sentCacheFlush = this.sentCacheFlush.then(async () => {
      const dump: Record<string, string> = {};
      for (const [id, msg] of this.sentMessages) {
        dump[id] = Buffer.from(proto.Message.encode(msg).finish()).toString("base64");
      }
      try {
        await writeFile(this.sentCachePath(), JSON.stringify(dump), "utf8");
      } catch (err) {
        // No es fatal: el caché en memoria sigue sirviendo hasta el próximo
        // restart. Solo perdemos durabilidad.
        logger.warn({ err }, "[wa] no se pudo persistir el caché de enviados");
      }
    });
  }

  private rememberSentMessage(id: string, message: proto.IMessage): void {
    if (this.sentMessages.size >= SENT_CACHE_MAX) {
      const oldest = this.sentMessages.keys().next().value;
      if (oldest !== undefined) this.sentMessages.delete(oldest);
    }
    this.sentMessages.set(id, message);
    this.persistSentCache();
  }

  async sendText(
    to: string,
    text: string
  ): Promise<{ ok: true; messageId: string | null } | { ok: false; error: string }> {
    if (!this.isReady() || !this.sock) {
      return { ok: false, error: "bot no esta pareado" };
    }

    // Normalizar a JID: WhatsApp espera "<digits>@s.whatsapp.net" para 1-a-1.
    const digits = to.replace(/^\+/, "").replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 15) {
      return { ok: false, error: `numero invalido: ${to}` };
    }
    let jid = `${digits}@s.whatsapp.net`;

    // Los users bajo los que puede estar guardada la sesión Signal de este
    // contacto. Arranca con el teléfono y suma lo que resuelva onWhatsApp.
    const sessionUsers = new Set<string>([digits]);

    // Validar/normalizar contra WhatsApp: devuelve el JID canónico y, si aplica,
    // el LID (direccionamiento nuevo, sospechoso del bug "Waiting for this
    // message"). Best-effort: si falla, seguimos con el JID construido a mano.
    try {
      const results = await this.sock.onWhatsApp(jid);
      const hit = results?.[0];
      if (hit?.exists) {
        logger.info(
          { to: digits, canonical: hit.jid, lid: hit.lid ?? null },
          "[wa] onWhatsApp resuelto"
        );
        if (typeof hit.jid === "string" && hit.jid) jid = hit.jid;
        // `lid` viene tipado como `unknown` en baileys 6.7.24.
        if (typeof hit.lid === "string" && hit.lid) {
          const lidUser = jidDecode(hit.lid)?.user;
          if (lidUser) sessionUsers.add(lidUser);
        }
      } else {
        logger.warn({ to: digits }, "[wa] onWhatsApp: numero sin cuenta de WhatsApp o sin resultado");
      }
    } catch (err) {
      logger.warn({ to: digits, err }, "[wa] onWhatsApp fallo, uso JID construido");
    }

    // El JID con el que realmente vamos a enviar es el que manda: si es un LID,
    // la sesión está bajo el LID y borrar la del teléfono no hacía nada.
    const jidUser = jidDecode(jid)?.user;
    if (jidUser) sessionUsers.add(jidUser);

    // Limpiar la sesión SOLO si hay evidencia de que quedó rancia (el contacto
    // pidió reenvío de algún mensaje nuestro).
    //
    // Antes esto corría en CADA envío. Mientras apuntaba al user equivocado era
    // casi un no-op y no se notaba; al corregir el target (3-ago-2026) pasó a
    // borrar de verdad la sesión en uso, con lo cual cada mensaje arrancaba una
    // negociación nueva desde cero — más frágil que reusar una sesión que ya
    // funciona, y el destinatario veía "Esperando este mensaje" hasta que el
    // reenvío lo resolvía.
    const stale = [...sessionUsers].filter((u) => this.staleSessions.has(u));
    if (stale.length > 0) {
      await this.resetSession([...sessionUsers]);
      for (const u of sessionUsers) this.staleSessions.delete(u);
      logger.info({ to: digits, stale }, "[wa] sesión rancia, renegocia en este envío");
    }

    try {
      const res = await this.sock.sendMessage(jid, { text });
      const id = res?.key?.id;
      if (id && res?.message) {
        this.rememberSentMessage(id, res.message);
      }
      logger.info({ jid, msgId: id }, "[wa] sendMessage enviado");
      return { ok: true, messageId: id ?? null };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
