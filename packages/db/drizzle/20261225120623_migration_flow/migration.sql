-- metadata
ALTER TABLE "migration_items" ADD COLUMN IF NOT EXISTS "kind_name" text;
--> statement-breakpoint
-- metadata
ALTER TABLE "migration_items" ADD COLUMN IF NOT EXISTS "detail" text;
--> statement-breakpoint
-- metadata
ALTER TABLE "migration_services" ADD COLUMN IF NOT EXISTS "repository" text;
--> statement-breakpoint
-- metadata
ALTER TABLE "migrations" ADD COLUMN IF NOT EXISTS "scope" text;
--> statement-breakpoint
-- metadata
ALTER TABLE "migrations" ADD COLUMN IF NOT EXISTS "live_continued_at" timestamp with time zone;
--> statement-breakpoint
-- metadata
ALTER TABLE "migrations" ADD COLUMN IF NOT EXISTS "import_approved_at" timestamp with time zone;
--> statement-breakpoint
-- metadata
ALTER TABLE "migrations" ADD COLUMN IF NOT EXISTS "reviewed_at" timestamp with time zone;
