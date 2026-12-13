-- metadata
CREATE TABLE IF NOT EXISTS "alert_delivery_sends" (
	"org_id" text NOT NULL,
	"destination_id" text NOT NULL,
	"delivery_key" text NOT NULL,
	"sent_at" timestamp with time zone NOT NULL,
	"provider_message" text NOT NULL,
	"provider_reference" text,
	"response_code" integer,
	CONSTRAINT "alert_delivery_sends_pk" PRIMARY KEY ("org_id", "destination_id", "delivery_key")
);
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "alert_delivery_sends_sent_idx" ON "alert_delivery_sends" USING btree ("sent_at");
