CREATE TABLE IF NOT EXISTS "notificaciones_fallidas" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"turno_id" uuid NOT NULL,
	"tipo" text NOT NULL,
	"canal" text NOT NULL,
	"intentos" integer DEFAULT 1 NOT NULL,
	"primer_fallo_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ultimo_intento_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ultimo_error" text
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "notificaciones_fallidas" ADD CONSTRAINT "notificaciones_fallidas_turno_id_turnos_id_fk" FOREIGN KEY ("turno_id") REFERENCES "public"."turnos"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "notif_fallidas_turno_tipo_canal_unique" ON "notificaciones_fallidas" USING btree ("turno_id","tipo","canal");