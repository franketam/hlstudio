import { db } from "@/db/client";
import { env } from "@/lib/env";
import { enviarConfirmaciones } from "./confirmacion-core";

/**
 * Envía las notificaciones de confirmación al crear un turno:
 *   - cliente: confirmación de su reserva con link único de cancelación
 *   - barbero: notificación de nueva reserva con datos de contacto
 *
 * Canal: WhatsApp si el destinatario tiene teléfono cargado y el bot está
 * configurado, más email si lo tiene. Ver `server/notif/dispatch.ts`.
 *
 * Idempotencia: por (turno_id, tipo, canal) en `notificaciones_enviadas`.
 * Si un envío falla de forma transitoria, el cron lo reintenta
 * (`server/notif/reintentos.ts`).
 *
 * Robustez: cualquier error es capturado y logueado. Esta función nunca tira —
 * el booking ya fue creado y no debe romper por una falla de envío.
 *
 * La lógica vive en `confirmacion-core.ts` (sin `server-only`, la usa también
 * el cron). Nombre histórico (`sendConfirmacionEmails`) se mantiene para no
 * tocar callers, aunque hoy puede mandar WA.
 */
export async function sendConfirmacionEmails(turnoId: string): Promise<void> {
  try {
    await enviarConfirmaciones(db, turnoId, { appUrl: env.NEXT_PUBLIC_APP_URL });
  } catch (err) {
    console.error("[notif.sendConfirmacionEmails] error fatal", err);
  }
}
