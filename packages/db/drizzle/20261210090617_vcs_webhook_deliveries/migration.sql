-- metadata
CREATE TABLE IF NOT EXISTS "vcs_webhook_deliveries" (
	"provider" text NOT NULL,
	"delivery_key" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "vcs_webhook_deliveries_provider_key_pk" PRIMARY KEY ("provider", "delivery_key")
);
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "vcs_webhook_deliveries_expires_idx" ON "vcs_webhook_deliveries" USING btree ("expires_at");
