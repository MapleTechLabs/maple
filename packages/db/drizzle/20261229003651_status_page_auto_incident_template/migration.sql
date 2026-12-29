-- metadata
CREATE TABLE IF NOT EXISTS "status_page_auto_incident_openings" (
	"page_id" text NOT NULL,
	"alert_incident_id" text NOT NULL,
	"org_id" text NOT NULL,
	CONSTRAINT "status_page_auto_incident_openings_pk" PRIMARY KEY ("page_id", "alert_incident_id")
);
--> statement-breakpoint
-- metadata
CREATE TABLE IF NOT EXISTS "status_page_component_daily" (
	"component_id" text NOT NULL,
	"day" text NOT NULL,
	"org_id" text NOT NULL,
	"checks" integer NOT NULL,
	"failures" integer NOT NULL,
	"down_checks" integer NOT NULL,
	CONSTRAINT "status_page_component_daily_pk" PRIMARY KEY ("component_id", "day")
);
--> statement-breakpoint
-- metadata
ALTER TABLE "status_page_components" ADD COLUMN IF NOT EXISTS "monitor_since_day" text;
--> statement-breakpoint
-- metadata
ALTER TABLE "status_pages" ADD COLUMN IF NOT EXISTS "auto_incident_template" jsonb NOT NULL DEFAULT '{"title":null,"message":null,"impact":"major","delay_minutes":0}';
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "status_page_auto_incident_openings_org_idx" ON "status_page_auto_incident_openings" USING btree ("org_id");
--> statement-breakpoint
-- metadata
CREATE INDEX IF NOT EXISTS "status_page_component_daily_org_idx" ON "status_page_component_daily" USING btree ("org_id");
--> statement-breakpoint
-- metadata
ALTER TABLE "status_page_auto_incident_openings" ADD CONSTRAINT "status_page_auto_incident_openings_page_id_status_pages_id_fk" FOREIGN KEY ("page_id") REFERENCES "status_pages" ("id") ON DELETE CASCADE;
--> statement-breakpoint
-- metadata
ALTER TABLE "status_page_component_daily" ADD CONSTRAINT "status_page_component_daily_Bn2uEg2kdY7g_fk" FOREIGN KEY ("component_id") REFERENCES "status_page_components" ("id") ON DELETE CASCADE;
--> statement-breakpoint
-- An automatic incident opened before this migration must not come back once someone deletes it.
INSERT INTO "status_page_auto_incident_openings" ("page_id", "alert_incident_id", "org_id")
SELECT "page_id", "alert_incident_id", "org_id" FROM "status_page_incidents" WHERE "alert_incident_id" IS NOT NULL
ON CONFLICT DO NOTHING;
