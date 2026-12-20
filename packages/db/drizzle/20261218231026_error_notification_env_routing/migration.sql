-- metadata
ALTER TABLE "error_incidents" ADD COLUMN IF NOT EXISTS "deployment_envs_json" jsonb NOT NULL DEFAULT '[]';
--> statement-breakpoint
-- metadata
ALTER TABLE "error_notification_policies" ADD COLUMN IF NOT EXISTS "environment_routes_json" jsonb NOT NULL DEFAULT '[]';
