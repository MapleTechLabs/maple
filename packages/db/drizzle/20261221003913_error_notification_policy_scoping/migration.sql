-- metadata
ALTER TABLE "error_incidents" ADD COLUMN IF NOT EXISTS "triggering_scopes_json" jsonb NOT NULL DEFAULT '[]';
--> statement-breakpoint
-- metadata
ALTER TABLE "error_incidents" ADD COLUMN IF NOT EXISTS "notification_dispatched" boolean NOT NULL DEFAULT true;
--> statement-breakpoint
-- metadata
ALTER TABLE "error_notification_policies" ADD COLUMN IF NOT EXISTS "environments_json" jsonb NOT NULL DEFAULT '[]';
--> statement-breakpoint
-- metadata
ALTER TABLE "error_notification_policies" ADD COLUMN IF NOT EXISTS "exclude_environments_json" jsonb NOT NULL DEFAULT '[]';
--> statement-breakpoint
-- metadata
ALTER TABLE "error_notification_policies" ADD COLUMN IF NOT EXISTS "service_names_json" jsonb NOT NULL DEFAULT '[]';
--> statement-breakpoint
-- metadata
ALTER TABLE "error_notification_policies" ADD COLUMN IF NOT EXISTS "exclude_service_names_json" jsonb NOT NULL DEFAULT '[]';
