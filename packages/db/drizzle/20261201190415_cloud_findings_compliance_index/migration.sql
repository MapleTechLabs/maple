-- Not CONCURRENTLY: migrations run inside a transaction. The build holds a SHARE lock on
-- cloud_security_findings for the length of one scan; pollers' upserts wait that long.
-- metadata
CREATE INDEX IF NOT EXISTS "cloud_security_findings_org_passed_control_idx" ON "cloud_security_findings" USING btree ("org_id", "security_control_id") WHERE "compliance_status" = 'PASSED';
--> statement-breakpoint
-- Once: Security Hub's first read used to skip passed controls. A null cursor makes the next poll
-- read every active result again, passed ones included, and fill the compliance columns.
UPDATE "cloud_security_service_states" SET "cursor_at" = NULL WHERE "source" = 'securityhub' AND "cursor_at" IS NOT NULL;
