-- metadata
ALTER TABLE "vcs_installations" ADD COLUMN IF NOT EXISTS "status_changed_at" timestamp with time zone;
--> statement-breakpoint
-- Existing rows get an ordering mark, so an event older than their last write stays stale.
UPDATE "vcs_installations" SET "status_changed_at" = "updated_at" WHERE "status_changed_at" IS NULL;
