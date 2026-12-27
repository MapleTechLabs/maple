-- metadata
ALTER TABLE "agent_feedback" ADD COLUMN IF NOT EXISTS "done_at" timestamp with time zone;
--> statement-breakpoint
-- metadata
ALTER TABLE "agent_feedback" ADD COLUMN IF NOT EXISTS "done_by" text;
