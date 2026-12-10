-- metadata
ALTER TABLE "org_clickhouse_settings" ADD COLUMN IF NOT EXISTS "access_client_id" text;
--> statement-breakpoint
-- metadata
ALTER TABLE "org_clickhouse_settings" ADD COLUMN IF NOT EXISTS "access_client_secret_ciphertext" text;
--> statement-breakpoint
-- metadata
ALTER TABLE "org_clickhouse_settings" ADD COLUMN IF NOT EXISTS "access_client_secret_iv" text;
--> statement-breakpoint
-- metadata
ALTER TABLE "org_clickhouse_settings" ADD COLUMN IF NOT EXISTS "access_client_secret_tag" text;
