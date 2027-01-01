-- metadata
CREATE TABLE IF NOT EXISTS "migration_activity" (
	"id" text NOT NULL,
	"org_id" text NOT NULL,
	"migration_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"actor" text NOT NULL,
	"tone" text NOT NULL,
	"text" text NOT NULL,
	"detail" text,
	CONSTRAINT "migration_activity_pkey" PRIMARY KEY ("id")
);
--> statement-breakpoint
-- metadata
CREATE TABLE IF NOT EXISTS "migration_agents" (
	"id" text NOT NULL,
	"org_id" text NOT NULL,
	"migration_id" text NOT NULL,
	"created_by" text NOT NULL,
	"code_hash" text NOT NULL,
	"code_expires_at" timestamp with time zone NOT NULL,
	"api_key_id" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "migration_agents_pkey" PRIMARY KEY ("id")
);
--> statement-breakpoint
-- metadata
CREATE TABLE IF NOT EXISTS "migration_days" (
	"org_id" text NOT NULL,
	"migration_id" text NOT NULL,
	"tool" text NOT NULL,
	"signal" text NOT NULL,
	"day" text NOT NULL,
	"parts" integer,
	"source_records" bigint,
	"maple_records" bigint,
	"checked_at" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "migration_days_pkey" PRIMARY KEY ("migration_id", "tool", "signal", "day")
);
--> statement-breakpoint
-- metadata
CREATE TABLE IF NOT EXISTS "migration_files" (
	"org_id" text NOT NULL,
	"migration_id" text NOT NULL,
	"tool" text NOT NULL,
	"signal" text NOT NULL,
	"day" text NOT NULL,
	"part" integer NOT NULL,
	"state" text NOT NULL,
	"object_key" text,
	"records" integer NOT NULL,
	"bytes" integer NOT NULL,
	"imported_batches" integer NOT NULL DEFAULT 0,
	"imported_records" integer NOT NULL DEFAULT 0,
	"cut_records" integer NOT NULL DEFAULT 0,
	"refused_records" integer NOT NULL DEFAULT 0,
	"error" text,
	"imported_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "migration_files_pkey" PRIMARY KEY ("migration_id", "tool", "signal", "day", "part")
);
--> statement-breakpoint
-- metadata
CREATE TABLE IF NOT EXISTS "migration_items" (
	"id" text NOT NULL,
	"org_id" text NOT NULL,
	"migration_id" text NOT NULL,
	"tool" text NOT NULL,
	"kind" text NOT NULL,
	"source_id" text NOT NULL,
	"source_url" text,
	"name" text NOT NULL,
	"state" text NOT NULL,
	"reason" text,
	"maple_id" text,
	"check_state" text NOT NULL,
	"check" jsonb,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "migration_items_pkey" PRIMARY KEY ("id")
);
--> statement-breakpoint
-- metadata
CREATE TABLE IF NOT EXISTS "migration_problems" (
	"id" text NOT NULL,
	"org_id" text NOT NULL,
	"migration_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"step" text NOT NULL,
	"tool" text,
	"problem" text NOT NULL,
	"helped" text,
	"minutes" integer,
	CONSTRAINT "migration_problems_pkey" PRIMARY KEY ("id")
);
--> statement-breakpoint
-- metadata
CREATE TABLE IF NOT EXISTS "migration_pull_requests" (
	"org_id" text NOT NULL,
	"migration_id" text NOT NULL,
	"url" text NOT NULL,
	"purpose" text NOT NULL,
	"state" text NOT NULL,
	"state_changed_at" timestamp with time zone NOT NULL,
	"title" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "migration_pull_requests_pkey" PRIMARY KEY ("migration_id", "url")
);
--> statement-breakpoint
-- metadata
CREATE TABLE IF NOT EXISTS "migration_services" (
	"org_id" text NOT NULL,
	"migration_id" text NOT NULL,
	"service" text NOT NULL,
	"runtime" text,
	"setup_path" text,
	"tools" jsonb NOT NULL,
	"skipped" boolean NOT NULL DEFAULT false,
	"live_since" jsonb NOT NULL,
	"known_days" jsonb,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "migration_services_pkey" PRIMARY KEY ("migration_id", "service")
);
--> statement-breakpoint
-- metadata
CREATE TABLE IF NOT EXISTS "migration_tools" (
	"org_id" text NOT NULL,
	"migration_id" text NOT NULL,
	"tool" text NOT NULL,
	"name" text NOT NULL,
	"state" text NOT NULL,
	"adapter" text NOT NULL,
	"signals" jsonb NOT NULL,
	"note" text,
	"access_url" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "migration_tools_pkey" PRIMARY KEY ("migration_id", "tool")
);
--> statement-breakpoint
-- metadata
CREATE TABLE IF NOT EXISTS "migrations" (
	"id" text NOT NULL,
	"org_id" text NOT NULL,
	"created_by" text NOT NULL,
	"agent_name" text,
	"connected_at" timestamp with time zone,
	"agent_last_seen_at" timestamp with time zone,
	"read_finished_at" timestamp with time zone,
	"blocker" jsonb,
	"history" jsonb NOT NULL,
	"import_state" text NOT NULL,
	"import_started_at" timestamp with time zone,
	"import_finished_at" timestamp with time zone,
	"import_error" text,
	"needs_card" boolean NOT NULL DEFAULT false,
	"check_started_at" timestamp with time zone,
	"check_finished_at" timestamp with time zone,
	"alerts_decided_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"stopped_at" timestamp with time zone,
	"lease_until" timestamp with time zone,
	"next_attempt_at" timestamp with time zone,
	"consecutive_failures" integer NOT NULL DEFAULT 0,
	"live_looked_at" timestamp with time zone,
	"history_email_at" timestamp with time zone,
	"check_email_at" timestamp with time zone,
	"silent_email_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "migrations_pkey" PRIMARY KEY ("id")
);
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "migration_activity_migration_at_idx" ON "migration_activity" USING btree ("migration_id", "at");
--> statement-breakpoint
-- metadata
CREATE UNIQUE INDEX IF NOT EXISTS "migration_agents_code_hash_unq" ON "migration_agents" USING btree ("code_hash");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "migration_agents_migration_idx" ON "migration_agents" USING btree ("migration_id", "created_at");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "migration_agents_org_api_key_idx" ON "migration_agents" USING btree ("org_id", "api_key_id");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "migration_files_migration_state_day_idx" ON "migration_files" USING btree ("migration_id", "state", "day");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "migration_items_org_maple_id_idx" ON "migration_items" USING btree ("org_id", "maple_id");
--> statement-breakpoint
-- metadata
CREATE UNIQUE INDEX IF NOT EXISTS "migration_items_source_unq" ON "migration_items" USING btree ("migration_id", "tool", "kind", "source_id");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "migration_problems_migration_at_idx" ON "migration_problems" USING btree ("migration_id", "at");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "migrations_org_created_idx" ON "migrations" USING btree ("org_id", "created_at");
--> statement-breakpoint
-- metadata
CREATE UNIQUE INDEX IF NOT EXISTS "migrations_org_open_unq" ON "migrations" USING btree ("org_id") WHERE ("finished_at" IS NULL AND "stopped_at" IS NULL);
