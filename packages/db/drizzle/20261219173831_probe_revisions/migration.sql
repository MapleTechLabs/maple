-- metadata
CREATE TABLE IF NOT EXISTS "probe_revisions" (
	"org_id" text NOT NULL,
	"service" text NOT NULL,
	"environment" text NOT NULL,
	"revision" bigint NOT NULL,
	"snapshot" jsonb NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "probe_revisions_pkey" PRIMARY KEY ("org_id", "service", "environment", "revision")
);
