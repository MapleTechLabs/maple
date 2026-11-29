-- metadata
ALTER TABLE "error_issue_pull_requests" ADD COLUMN IF NOT EXISTS "provider_updated_at" timestamp with time zone;
