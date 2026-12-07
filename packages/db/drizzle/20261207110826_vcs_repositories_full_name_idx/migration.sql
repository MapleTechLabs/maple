-- metadata
CREATE INDEX IF NOT EXISTS "vcs_repositories_org_full_name_idx" ON "vcs_repositories" USING btree (org_id, lower(full_name));
