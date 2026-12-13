-- metadata
CREATE TABLE IF NOT EXISTS "alert_delivery_sends" (
	"org_id" text NOT NULL,
	"destination_id" text NOT NULL,
	"delivery_key" text NOT NULL,
	"attempted_at" timestamp with time zone NOT NULL,
	"sent_at" timestamp with time zone NOT NULL,
	"provider_message" text NOT NULL,
	"provider_reference" text,
	"response_code" integer,
	"resolve_if_late" boolean NOT NULL,
	CONSTRAINT "alert_delivery_sends_pk" PRIMARY KEY ("org_id", "destination_id", "delivery_key")
);
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "alert_delivery_sends_destination_idx" ON "alert_delivery_sends" USING btree ("destination_id");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "alert_delivery_sends_sent_idx" ON "alert_delivery_sends" USING btree ("sent_at");
--> statement-breakpoint
-- metadata
ALTER TABLE "alert_delivery_sends" ADD CONSTRAINT "alert_delivery_sends_destination_id_alert_destinations_id_fk" FOREIGN KEY ("destination_id") REFERENCES "alert_destinations" ("id") ON DELETE CASCADE;
