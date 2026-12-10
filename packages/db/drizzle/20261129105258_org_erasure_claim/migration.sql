-- metadata
ALTER TABLE "org_erasures" ADD COLUMN IF NOT EXISTS "claimed_until" timestamp with time zone;
