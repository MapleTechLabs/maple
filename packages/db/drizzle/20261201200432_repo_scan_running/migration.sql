-- metadata
ALTER TABLE "repo_scans" ADD COLUMN IF NOT EXISTS "secret_status" text;
--> statement-breakpoint
-- metadata
CREATE UNIQUE INDEX IF NOT EXISTS "repo_scans_repo_running_idx" ON "repo_scans" USING btree ("repository_id") WHERE "status" = 'running';
