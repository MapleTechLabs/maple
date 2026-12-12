-- metadata
CREATE TABLE IF NOT EXISTS "vcs_repository_pr_activity" (
	"org_id" text NOT NULL,
	"repository_id" text NOT NULL,
	"day" timestamp with time zone NOT NULL,
	"opened" integer NOT NULL DEFAULT 0,
	CONSTRAINT "vcs_repository_pr_activity_pk" PRIMARY KEY ("repository_id", "day")
);
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "vcs_repository_pr_activity_org_day_idx" ON "vcs_repository_pr_activity" USING btree ("org_id", "day");
