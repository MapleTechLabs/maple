-- metadata
ALTER TABLE "vcs_installations" ADD COLUMN IF NOT EXISTS "status_changed_at" timestamp with time zone;
