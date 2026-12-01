-- metadata
CREATE TABLE IF NOT EXISTS "repo_scan_findings" (
	"id" text NOT NULL,
	"org_id" text NOT NULL,
	"repository_id" text NOT NULL,
	"kind" text NOT NULL,
	"rule_id" text NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"severity" text NOT NULL,
	"file_path" text NOT NULL,
	"start_line" integer,
	"end_line" integer,
	"commit_sha" text,
	"authored_at" timestamp with time zone,
	"fingerprint" text,
	"resolution" text,
	"resource_type" text,
	"resource" text,
	"primary_url" text,
	"status" text NOT NULL DEFAULT 'open',
	"first_seen_scan_id" text NOT NULL,
	"last_seen_scan_id" text NOT NULL,
	"first_seen_sha" text NOT NULL,
	"last_seen_sha" text NOT NULL,
	"fixed_scan_id" text,
	"fixed_sha" text,
	"status_reason" text,
	"status_changed_by" text,
	"status_changed_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "repo_scan_findings_pkey" PRIMARY KEY ("id")
);
--> statement-breakpoint
-- metadata
CREATE TABLE IF NOT EXISTS "repo_scans" (
	"id" text NOT NULL,
	"org_id" text NOT NULL,
	"repository_id" text NOT NULL,
	"commit_sha" text NOT NULL,
	"ref" text,
	"trigger" text NOT NULL,
	"status" text NOT NULL DEFAULT 'running',
	"secret_base_sha" text,
	"secret_mode" text,
	"secret_count" integer NOT NULL DEFAULT 0,
	"misconfiguration_count" integer NOT NULL DEFAULT 0,
	"error" text,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "repo_scans_pkey" PRIMARY KEY ("id")
);
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "repo_scan_findings_org_kind_status_idx" ON "repo_scan_findings" USING btree ("org_id", "kind", "status");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "repo_scan_findings_repo_kind_idx" ON "repo_scan_findings" USING btree ("repository_id", "kind");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "repo_scans_org_started_idx" ON "repo_scans" USING btree ("org_id", "started_at");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "repo_scans_repo_started_idx" ON "repo_scans" USING btree ("repository_id", "started_at");
