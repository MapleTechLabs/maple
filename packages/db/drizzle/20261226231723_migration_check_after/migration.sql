-- metadata
ALTER TABLE "migration_items" ADD COLUMN IF NOT EXISTS "check_after" timestamp with time zone;
