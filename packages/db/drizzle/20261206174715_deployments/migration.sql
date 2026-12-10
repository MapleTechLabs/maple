-- metadata
CREATE TABLE IF NOT EXISTS "deployments" (
	"id" text NOT NULL,
	"org_id" text NOT NULL,
	"stack" text NOT NULL,
	"stage" text NOT NULL,
	"environment" text,
	"release" text,
	"services" jsonb NOT NULL,
	"outcome" text NOT NULL,
	"ci_url" text,
	"actor" text,
	"idempotency_key" text,
	"snapshot" jsonb,
	"resource_count" integer NOT NULL,
	"edge_count" integer NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone NOT NULL DEFAULT now(),
	"created_at" timestamp with time zone NOT NULL DEFAULT now(),
	CONSTRAINT "deployments_pkey" PRIMARY KEY ("id")
);
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "deployments_org_created_idx" ON "deployments" USING btree ("org_id", "created_at");
--> statement-breakpoint
-- metadata
CREATE UNIQUE INDEX IF NOT EXISTS "deployments_org_idempotency_key_idx" ON "deployments" USING btree ("org_id", "idempotency_key") WHERE "idempotency_key" IS NOT NULL;
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "deployments_org_stack_stage_created_idx" ON "deployments" USING btree ("org_id", "stack", "stage", "created_at");
