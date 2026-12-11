import { and, eq, gt, inArray, lt, sql } from "drizzle-orm";
import {
  barberos,
  clientes,
  notificacionesEnviadas,
  notificacionesFallidas,
  turnos,
} from "@/db/schema";
import { telefonoParaWa, type Db } from "./dispatch";
import {
  enviarConfirmaciones,
  type ConfirmacionTipo,
} from "@/server/email/confirmacion-core";

/**
 * Reintento de confirmaciones de turno por WhatsApp que no salieron.
 *
 * La confirmación se manda una sola vez, al reservar. Si ese envío falla de
 * forma transitoria (bot caído, `bad-request`, timeout), el lock se libera y
 * antes nadie lo volvía a intentar: el cliente o el barbero se quedaban sin
 * aviso y no quedaba rastro (incidente 7-dic-2026, Leonel sin un solo aviso
 * durante días). Lo corre el cron de recordatorios cada ~10 min.
 *
 * Candidato = turno confirmado, futuro, creado hace entre 2 min y 7 días, al
 * que le falta la fila de WhatsApp de `confirmacion_cliente` o
 * `confirmacion_barbero` y cuyo destinatario tiene teléfono usable.
 *  - Los 2 min evitan pisarse con el envío original, que puede estar en vuelo
 *    (igual no habría doble envío: el claim es atómico).
 *  - Los 7 días acotan el barrido: no despertar turnos viejos de antes de
 *    que existiera el bot.
 *
 * Espaciado y tope: con el contador de `notificaciones_fallidas` (lo escribe
 * `dispatch.ts` en cada fallo transitorio, incluido el envío original). Un
 * número que falla siempre no se consulta cada 10 min para siempre: hacer
 * consultas sin fin desde una cuenta no oficial es como te ganás un ban.
 */

/** Minutos a esperar desde el último intento, según cuántos fallaron ya. */
const ESPERA_MIN_POR_INTENTOS = [0, 10, 30, 60, 180, 360] as const;
/** Con esta cantidad de fallos se deja de intentar (~11h de ventana). */
export const MAX_INTENTOS = ESPERA_MIN_POR_INTENTOS.length;
/** Tope de envíos por barrido: el primer barrido tras una caída larga no
 *  debería disparar una ráfaga de golpe. El resto sale en el siguiente tick. */
const MAX_ENVIOS_POR_BARRIDO = 20;

const GRACIA_MS = 2 * 60_000;
const VENTANA_MS = 7 * 24 * 60 * 60_000;

export type ReintentoLog = (
  level: "info" | "warn" | "error",
  msg: string,
  extra?: Record<string, unknown>
) => void;

export type ReintentosResumen = {
  candidatos: number;
  enEspera: number;
  agotados: number;
  intentados: number;
  enviados: number;
  fallidos: number;
  postergados: number;
};

type Pendiente = {
  turnoId: string;
  tipo: ConfirmacionTipo;
  inicio: Date;
  intentosPrevios: number;
};

export async function reintentarConfirmaciones(
  db: Db,
  now: Date,
  opts: { appUrl: string; dryRun: boolean; log: ReintentoLog }
): Promise<ReintentosResumen> {
  const resumen: ReintentosResumen = {
    candidatos: 0,
    enEspera: 0,
    agotados: 0,
    intentados: 0,
    enviados: 0,
    fallidos: 0,
    postergados: 0,
  };

  // Sin bot no hay canal que reintentar (mismo criterio que `elegirCanal`).
  if (!(process.env.WHATSAPP_BOT_URL ?? "").trim()) return resumen;

  const tieneWa = (tipo: ConfirmacionTipo) =>
    sql<boolean>`exists (
      select 1 from ${notificacionesEnviadas} n
      where n.turno_id = ${turnos.id} and n.tipo = ${tipo} and n.canal = 'whatsapp'
    )`;

  const filas = await db
    .select({
      turnoId: turnos.id,
      inicio: turnos.inicioTs,
      clienteTelefono: clientes.telefono,
      barberoTelefono: barberos.telefono,
      clienteTieneWa: tieneWa("confirmacion_cliente"),
      barberoTieneWa: tieneWa("confirmacion_barbero"),
    })
    .from(turnos)
    .innerJoin(clientes, eq(clientes.id, turnos.clienteId))
    .innerJoin(barberos, eq(barberos.id, turnos.barberoId))
    .where(
      and(
        eq(turnos.estado, "confirmado"),
        gt(turnos.inicioTs, now),
        gt(turnos.createdAt, new Date(now.getTime() - VENTANA_MS)),
        lt(turnos.createdAt, new Date(now.getTime() - GRACIA_MS))
      )
    );

  const faltantes: Omit<Pendiente, "intentosPrevios">[] = [];
  for (const f of filas) {
    if (!f.clienteTieneWa && telefonoParaWa(f.clienteTelefono)) {
      faltantes.push({ turnoId: f.turnoId, tipo: "confirmacion_cliente", inicio: f.inicio });
    }
    if (!f.barberoTieneWa && telefonoParaWa(f.barberoTelefono)) {
      faltantes.push({ turnoId: f.turnoId, tipo: "confirmacion_barbero", inicio: f.inicio });
    }
  }
  resumen.candidatos = faltantes.length;
  if (faltantes.length === 0) return resumen;

  const fallidas = await db
    .select({
      turnoId: notificacionesFallidas.turnoId,
      tipo: notificacionesFallidas.tipo,
      intentos: notificacionesFallidas.intentos,
      ultimoIntentoAt: notificacionesFallidas.ultimoIntentoAt,
    })
    .from(notificacionesFallidas)
    .where(
      and(
        eq(notificacionesFallidas.canal, "whatsapp"),
        inArray(
          notificacionesFallidas.turnoId,
          [...new Set(faltantes.map((p) => p.turnoId))]
        )
      )
    );
  const fallidaDe = new Map(fallidas.map((r) => [`${r.turnoId}:${r.tipo}`, r]));

  // Los turnos más próximos primero: si hay que postergar algo por el tope,
  // que sea lo que tiene más margen.
  faltantes.sort((a, b) => a.inicio.getTime() - b.inicio.getTime());

  const pendientes: Pendiente[] = [];
  for (const p of faltantes) {
    const prev = fallidaDe.get(`${p.turnoId}:${p.tipo}`);
    const intentosPrevios = prev?.intentos ?? 0;
    if (intentosPrevios >= MAX_INTENTOS) {
      resumen.agotados++;
      continue;
    }
    const esperaMs = (ESPERA_MIN_POR_INTENTOS[intentosPrevios] ?? 0) * 60_000;
    if (prev && now.getTime() - prev.ultimoIntentoAt.getTime() < esperaMs) {
      resumen.enEspera++;
      continue;
    }
    pendientes.push({ ...p, intentosPrevios });
  }

  for (const p of pendientes) {
    if (resumen.intentados >= MAX_ENVIOS_POR_BARRIDO) {
      resumen.postergados++;
      continue;
    }
    resumen.intentados++;
    const ctx = {
      turnoId: p.turnoId,
      tipo: p.tipo,
      inicio: p.inicio.toISOString(),
      intento: p.intentosPrevios + 1,
    };

    if (opts.dryRun) {
      opts.log("info", "dry-run: reintentaria confirmacion", ctx);
      continue;
    }

    let res;
    try {
      res = await enviarConfirmaciones(db, p.turnoId, {
        appUrl: opts.appUrl,
        tipos: [p.tipo],
      });
    } catch (err) {
      resumen.fallidos++;
      opts.log("error", "reintento de confirmacion: excepcion", {
        ...ctx,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    const wa = res?.[p.tipo]?.find((r) => r.canal === "whatsapp");
    if (wa?.ok) {
      resumen.enviados++;
      opts.log("info", "reintento de confirmacion: enviado", {
        ...ctx,
        providerId: wa.providerId,
      });
    } else if (wa && !wa.ok && wa.code === "claim_lost") {
      // Lo mandó otro proceso entre la consulta y el envío: ya está.
      opts.log("info", "reintento de confirmacion: ya enviado por otro proceso", ctx);
    } else {
      resumen.fallidos++;
      const detail = wa && !wa.ok ? `${wa.code}: ${wa.detail ?? ""}` : "sin resultado de whatsapp";
      const agotado = ctx.intento >= MAX_INTENTOS;
      opts.log(
        "error",
        agotado
          ? "reintento de confirmacion: AGOTADO, no se vuelve a intentar"
          : "reintento de confirmacion: fallo",
        { ...ctx, maxIntentos: MAX_INTENTOS, detail }
      );
    }
  }

  return resumen;
}
