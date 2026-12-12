-- metadata
CREATE TABLE IF NOT EXISTS "org_model_providers" (
	"org_id" text NOT NULL,
	"provider" text NOT NULL,
	"protocol" text,
	"base_url" text,
	"model" text,
	"credential" text NOT NULL,
	"key_ciphertext" text,
	"key_iv" text,
	"key_tag" text,
	"key_hint" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"updated_by" text NOT NULL,
	CONSTRAINT "org_model_providers_pkey" PRIMARY KEY ("org_id")
);
