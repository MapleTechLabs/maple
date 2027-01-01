-- metadata
ALTER TABLE "vcs_repository_pr_activity" ADD COLUMN IF NOT EXISTS "reviews_started" integer NOT NULL DEFAULT 0;
