import { eq } from "drizzle-orm";
import { barberos, clientes, servicios, turnos } from "@/db/schema";
import { renderConfirmacionCliente } from "./templates/confirmacion-cliente";
import { renderNotificacionBarbero } from "./templates/notificacion-barbero";
import {
  renderConfirmacionClienteWa,
  renderConfirmacionBarberoWa,
} from "@/server/whatsapp/templates";
import {
  dispatchNotificacion,
  telefonoParaWa,
  type Db,
  type DispatchResult,
} from "@/server/notif/dispatch";

/**
 * Núcleo del envío de confirmaciones de un turno (cliente + barbero).
 *
 * Este módulo NO importa `@/db/client` ni `@/lib/env`: lo usan tanto la app
 * (vía `send-confirmacion.ts`) como el cron standalone de reintentos
 * (`scripts/recordatorios.ts`), y el bundle esbuild de scripts explota si toca
 * `server-only`. El `db` y la URL pública llegan por parámetro.
 *
 * Es idempotente: cada (turno, tipo, canal) se reclama con un INSERT atómico en
 * `notificaciones_enviadas`, así que llamarlo de nuevo solo manda lo que falta.
 */

export type ConfirmacionTipo = "confirmacion_cliente" | "confirmacion_barbero";

export type EnviarConfirmacionesOpts = {
  appUrl: string;
  /** Restringe a estos tipos (el reintento manda solo lo que le toca). */
  tipos?: ConfirmacionTipo[];
};

export type ConfirmacionesResultado = Partial<Record<ConfirmacionTipo, DispatchResult[]>>;

export async function enviarConfirmaciones(
  db: Db,
  turnoId: string,
  opts: EnviarConfirmacionesOpts
): Promise<ConfirmacionesResultado | null> {
  const ctx = await loadTurnoContext(db, turnoId);
  if (!ctx) {
    console.warn(`[notif] turno no encontrado: ${turnoId}`);
    return null;
  }

  const base = opts.appUrl.replace(/\/$/, "");
  const cancelUrl = `${base}/turno/${ctx.cancelToken}`;
  const adminUrl = `${base}/admin/agenda`;
  const quiere = (t: ConfirmacionTipo) => !opts.tipos || opts.tipos.includes(t);
  const out: ConfirmacionesResultado = {};

  // -- Cliente --
  if (quiere("confirmacion_cliente") && (ctx.clienteEmail || ctx.clienteTelefono)) {
    const emailRendered = ctx.clienteEmail
      ? renderConfirmacionCliente({
          clienteNombre: ctx.clienteNombre,
          barberoNombre: ctx.barberoNombre,
          servicioNombre: ctx.servicioNombre,
          inicio: ctx.inicio,
          duracionMin: ctx.servicioDuracionMin,
          precioTotal: ctx.precioTotal,
          cancelUrl,
        })
      : null;

    const waText = renderConfirmacionClienteWa({
      clienteNombre: ctx.clienteNombre,
      barberoNombre: ctx.barberoNombre,
      servicioNombre: ctx.servicioNombre,
      inicio: ctx.inicio,
      duracionMin: ctx.servicioDuracionMin,
      precioTotal: ctx.precioTotal,
      cancelUrl,
    });

    // Cliente: estrategia "both" — manda WA + email en paralelo si ambos
    // disponibles. Cada canal es independiente; si uno falla el otro sigue.
    const results = await dispatchNotificacion(
      db,
      {
        turnoId,
        tipo: "confirmacion_cliente",
        destinatarioTelefono: telefonoParaWa(ctx.clienteTelefono),
        destinatarioEmail: ctx.clienteEmail,
        waText,
        emailPayload: {
          to: ctx.clienteEmail ?? "",
          subject: emailRendered?.subject ?? "",
          html: emailRendered?.html ?? "",
          text: emailRendered?.text,
        },
      },
      "both"
    );

    for (const r of results) logDispatchResult("confirmacion_cliente", turnoId, r);
    out.confirmacion_cliente = results;
  }

  // -- Barbero --
  // Solo si tiene email o teléfono cargado. Si null en ambos → barbero no
  // recibe notificación.
  if (quiere("confirmacion_barbero") && (ctx.barberoEmail || ctx.barberoTelefono)) {
    const emailRendered = ctx.barberoEmail
      ? renderNotificacionBarbero({
          barberoNombre: ctx.barberoNombre,
          clienteNombre: ctx.clienteNombre,
          clienteTelefono: ctx.clienteTelefono,
          clienteEmail: ctx.clienteEmail ?? "",
          servicioNombre: ctx.servicioNombre,
          inicio: ctx.inicio,
          duracionMin: ctx.servicioDuracionMin,
          precioTotal: ctx.precioTotal,
          adminUrl,
        })
      : null;

    const waText = renderConfirmacionBarberoWa({
      barberoNombre: ctx.barberoNombre,
      clienteNombre: ctx.clienteNombre,
      clienteTelefono: ctx.clienteTelefono,
      servicioNombre: ctx.servicioNombre,
      inicio: ctx.inicio,
      duracionMin: ctx.servicioDuracionMin,
      precioTotal: ctx.precioTotal,
    });

    // Barbero: estrategia "both" — WA + email en paralelo si ambos están
    // disponibles. Garantiza que el barbero reciba el aviso aunque WhatsApp
    // quede colgado en "Waiting for this message". Si solo tiene uno de los
    // dos canales, manda por ese.
    const results = await dispatchNotificacion(
      db,
      {
        turnoId,
        tipo: "confirmacion_barbero",
        destinatarioTelefono: telefonoParaWa(ctx.barberoTelefono),
        destinatarioEmail: ctx.barberoEmail,
        waText,
        emailPayload: {
          to: ctx.barberoEmail ?? "",
          subject: emailRendered?.subject ?? "",
          html: emailRendered?.html ?? "",
          text: emailRendered?.text,
          ...(ctx.clienteEmail ? { replyTo: ctx.clienteEmail } : {}),
        },
      },
      "both"
    );

    for (const r of results) logDispatchResult("confirmacion_barbero", turnoId, r);
    out.confirmacion_barbero = results;
  }

  return out;
}

type TurnoCtx = {
  turnoId: string;
  inicio: Date;
  precioTotal: string;
  cancelToken: string;
  clienteNombre: string;
  clienteTelefono: string;
  clienteEmail: string | null;
  barberoNombre: string;
  barberoEmail: string | null;
  barberoTelefono: string | null;
  servicioNombre: string;
  servicioDuracionMin: number;
};

async function loadTurnoContext(db: Db, turnoId: string): Promise<TurnoCtx | null> {
  const [row] = await db
    .select({
      turnoId: turnos.id,
      inicio: turnos.inicioTs,
      precioTotal: turnos.precioTotal,
      cancelToken: turnos.cancelToken,
      clienteNombre: clientes.nombre,
      clienteTelefono: clientes.telefono,
      clienteEmail: clientes.email,
      barberoNombre: barberos.nombre,
      barberoEmail: barberos.email,
      barberoTelefono: barberos.telefono,
      servicioNombre: servicios.nombre,
      servicioDuracionMin: servicios.duracionMin,
    })
    .from(turnos)
    .innerJoin(clientes, eq(clientes.id, turnos.clienteId))
    .innerJoin(barberos, eq(barberos.id, turnos.barberoId))
    .innerJoin(servicios, eq(servicios.id, turnos.servicioId))
    .where(eq(turnos.id, turnoId))
    .limit(1);

  return row ?? null;
}

function logDispatchResult(tipo: string, turnoId: string, r: DispatchResult): void {
  if (r.ok) {
    console.log(
      `[notif] ${tipo} enviado via ${r.canal} turnoId=${turnoId} providerId=${r.providerId ?? "n/a"}`
    );
    return;
  }
  if (r.code === "skipped_sin_destinatario") {
    console.warn(`[notif] ${tipo} skip: sin destinatario para ${r.canal} turnoId=${turnoId}`);
    return;
  }
  if (r.code === "claim_lost") {
    console.log(
      `[notif] ${tipo} ya enviado por otro proceso (canal=${r.canal}) turnoId=${turnoId}`
    );
    return;
  }
  console.error(
    `[notif] ${tipo} fallo (canal=${r.canal}, code=${r.code}) turnoId=${turnoId}: ${r.detail ?? ""}`
  );
}
