import * as PG from "@maple-dev/effect-orm/postgres"
import { ModelCredential, ModelProvider, ModelProtocol } from "@maple/domain/model-provider"
import { OrgId, UserId } from "@maple/primitives"

/**
 * How an org's AI turns reach a model, one row per org. No row means Maple's own account, which is
 * also what `provider = "maple"` writes: the row is removed rather than stored.
 *
 * The credential is either a sealed API key (AES-GCM, AAD-bound to the org, as the OpenRouter BYOK
 * key is) or workload identity: nothing stored, because Maple mints an OIDC token per turn from
 * `{api}/oidc/models` and the endpoint trusts that issuer.
 *
 * `org_openrouter_keys` stays what it was: the OpenRouter add-on's key, which the `openrouter`
 * provider reads. This table never holds an OpenRouter key.
 */
export const OrgModelProviders = PG.table("org_model_providers", {
	columns: {
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		provider: PG.brand(PG.text, ModelProvider),
		/** Only `custom` sets one; the fixed providers speak their own shape to their own endpoint. */
		protocol: PG.column(PG.nullable(PG.brand(PG.text, ModelProtocol)), { name: "protocol" }),
		baseUrl: PG.column(PG.nullable(PG.text), { name: "base_url" }),
		/** Null means the provider's default model. */
		model: PG.column(PG.nullable(PG.text), { name: "model" }),
		credential: PG.brand(PG.text, ModelCredential),
		/** Present only for `api_key`; a federated row stores no secret at all. */
		keyCiphertext: PG.column(PG.nullable(PG.text), { name: "key_ciphertext" }),
		keyIv: PG.column(PG.nullable(PG.text), { name: "key_iv" }),
		keyTag: PG.column(PG.nullable(PG.text), { name: "key_tag" }),
		/** The key's last four characters, so the settings page can say which key is in use. */
		keyHint: PG.column(PG.nullable(PG.text), { name: "key_hint" }),
		createdAt: PG.column(PG.timestamptzMillis, { name: "created_at" }),
		updatedAt: PG.column(PG.timestamptzMillis, { name: "updated_at" }),
		updatedBy: PG.column(PG.brand(PG.text, UserId), { name: "updated_by" }),
	},
	primaryKey: ["orgId"],
	tenantColumn: "orgId",
})

export type OrgModelProviderRow = PG.SelectRowOf<typeof OrgModelProviders>
