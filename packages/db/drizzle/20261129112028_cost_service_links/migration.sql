-- metadata
CREATE TABLE IF NOT EXISTS "cost_service_links" (
	"id" text NOT NULL,
	"org_id" text NOT NULL,
	"match" text NOT NULL,
	"value" text NOT NULL,
	"service_name" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"updated_by" text NOT NULL,
	CONSTRAINT "cost_service_links_pkey" PRIMARY KEY ("id")
);
--> statement-breakpoint
-- metadata
CREATE UNIQUE INDEX IF NOT EXISTS "cost_service_links_org_match_value_idx" ON "cost_service_links" USING btree ("org_id", "match", "value");
