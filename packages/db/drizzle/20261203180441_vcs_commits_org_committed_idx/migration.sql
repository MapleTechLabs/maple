-- metadata
CREATE INDEX IF NOT EXISTS "vcs_commits_org_committed_idx" ON "vcs_commits" USING btree ("org_id", "committed_at");
