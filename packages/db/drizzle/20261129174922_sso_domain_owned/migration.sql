-- metadata
ALTER TABLE "org_sso_domains" ADD COLUMN IF NOT EXISTS "clerk_domain_owned" boolean NOT NULL DEFAULT false;
