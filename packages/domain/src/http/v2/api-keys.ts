import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { Schema } from "effect"
import { ApiKeyId, PostgresTransactionId, UserId } from "@maple/primitives"
import { ApiKeyKind, ApiKeyNotFoundError, ApiKeyPersistenceError, CreatableApiKeyKind } from "../api-keys"
import { AuthorizationV2, V2Scope } from "./auth"
import { wireExample, ListOf, ListQuery, Timestamp } from "./envelopes"
import { V2InsufficientPermissions, V2ParameterInvalid } from "./errors"
import { PublicId, PublicIdPrefixes } from "./public-id"
import { publicError } from "./public-error"
import { EndpointAccess, handlerChecks } from "../endpoint-access"

/** `key_…` public ID ⇄ internal `ApiKeyId` (raw UUID). */
export const ApiKeyPublicId = PublicId(PublicIdPrefixes.apiKey, ApiKeyId)

const apiKeyExample = {
	id: "key_aXwpxqBkqtYwtBtmsGbR41",
	object: "api_key",
	name: "ci-pipeline",
	description: "Publishes deploys from the CI pipeline",
	key_prefix: "maple_ak_9f2c",
	kind: "standard",
	scopes: ["dashboards:read", "alerts:write"],
	revoked: false,
	revoked_at: null,
	last_used_at: "2026-07-15T09:12:00.000Z",
	expires_at: null,
	created_at: "2026-07-01T12:00:00.000Z",
	created_by: "user_2Nk8mXqPfR3yZ1aB4cD5eF6g",
	created_by_email: "ci@acme.com",
} as const

// v2 wire schemas are annotated `Schema.Struct`s (not `Schema.Class`). Effect's
// OpenAPI generation renders component-level `title`/`description`/`examples`
// from a Struct's annotations, but drops them for a `Schema.Class`; a Struct is
// also the schema consumers want (handlers return plain wire objects — the HTTP
// layer validates on encode). Field-level annotations render either way.
export const V2ApiKey = Schema.Struct({
	id: ApiKeyPublicId,
	object: Schema.Literal("api_key").annotate({
		description: 'The object type — always `"api_key"`.',
		examples: ["api_key"],
	}),
	name: Schema.String.annotate({
		description: "Human-readable label for the key, shown in the dashboard.",
		examples: ["ci-pipeline"],
	}),
	description: Schema.NullOr(Schema.String).annotate({
		description: "Optional longer description of what the key is for, or `null`.",
		examples: ["Publishes deploys from the CI pipeline"],
	}),
	key_prefix: Schema.String.annotate({
		description:
			"The non-secret leading portion of the key, safe to display. The full secret is returned only when the key is created or rolled.",
		examples: ["maple_ak_9f2c"],
	}),
	kind: ApiKeyKind.annotate({
		description: "Key type: `standard` for HTTP API access, `mcp` for the Model Context Protocol server.",
		examples: ["standard"],
	}),
	// Stored grants, not the request grammar: MCP OAuth tokens (`kind: "mcp"`) carry `mcp:tools`,
	// which V2Scope rejects, and failing it turned the whole list into a 500.
	scopes: Schema.NullOr(Schema.Array(Schema.String)).annotate({
		description:
			'The scopes granted to the key, or `null` for a legacy key with full access. MCP OAuth tokens (`kind: "mcp"`) carry `mcp:tools`.',
		examples: [["dashboards:read", "alerts:write"]],
	}),
	revoked: Schema.Boolean.annotate({
		description: "Whether the key has been revoked. Revoked keys can no longer authenticate.",
		examples: [false],
	}),
	revoked_at: Schema.NullOr(Timestamp).annotate({
		description: "When the key was revoked, or `null` if it is still active.",
	}),
	last_used_at: Schema.NullOr(Timestamp).annotate({
		description: "When the key was last used to authenticate a request, or `null` if never used.",
	}),
	expires_at: Schema.NullOr(Timestamp).annotate({
		description: "When the key expires, or `null` if it never expires.",
	}),
	created_at: Timestamp.annotate({
		description: "When the key was created.",
	}),
	created_by: UserId.annotate({
		description: "Maple user ID of the key's creator (e.g. `user_…`).",
	}),
	created_by_email: Schema.NullOr(Schema.String).annotate({
		description: "Email of the user who created the key, when known.",
		examples: ["ci@acme.com"],
	}),
}).annotate({
	identifier: "ApiKey",
	title: "API Key",
	description:
		"A credential for programmatic access to the Maple API, scoped to one organization. The secret is shown only once (at creation or roll); afterward only its `key_prefix` is stored and returned.",
	examples: [wireExample(apiKeyExample)],
})
export type V2ApiKey = typeof V2ApiKey.Type

const MutationTxidFields = {
	txid: Schema.optionalKey(PostgresTransactionId),
}

/** Returned only by create/roll — the one time the secret is visible. */
export const V2ApiKeyWithSecret = Schema.Struct({
	...V2ApiKey.fields,
	...MutationTxidFields,
	secret: Schema.String.annotate({
		description:
			"The full API key secret. **Returned only once**, in the create and roll responses — it cannot be retrieved later. Store it securely.",
		examples: ["maple_ak_9f2cB1x8Kt7pQ2wR5vN0sL3dJ6hM4gY9"],
	}),
}).annotate({
	identifier: "ApiKeyWithSecret",
	title: "API Key (with secret)",
	description:
		"An API key including its one-time `secret`. Returned only by the create and roll endpoints; every other endpoint returns the `ApiKey` object without the secret.",
	examples: [
		wireExample({
			...apiKeyExample,
			txid: "81234",
			secret: "maple_ak_9f2cB1x8Kt7pQ2wR5vN0sL3dJ6hM4gY9",
		}),
	],
})
export type V2ApiKeyWithSecret = typeof V2ApiKeyWithSecret.Type

/** Returned by revoke: the final resource plus optional Electric reconciliation metadata. */
export const V2ApiKeyMutationResponse = Schema.Struct({
	...V2ApiKey.fields,
	...MutationTxidFields,
}).annotate({
	identifier: "ApiKeyMutationResponse",
	title: "API Key mutation response",
	description:
		"The final API key state after a mutation. `txid` is optional reconciliation metadata for ElectricSQL-integrated clients; other public API consumers do not need it.",
	examples: [
		wireExample({
			...apiKeyExample,
			revoked: true,
			revoked_at: "2026-07-16T12:00:00.000Z",
			txid: "81234",
		}),
	],
})
export type V2ApiKeyMutationResponse = typeof V2ApiKeyMutationResponse.Type

export const V2ApiKeyCreateParams = Schema.Struct({
	name: Schema.String.check(Schema.isMinLength(1)).annotate({
		description: "Human-readable label for the key. Required, non-empty.",
		examples: ["ci-pipeline"],
	}),
	description: Schema.optionalKey(
		Schema.String.annotate({
			description: "Optional longer description of what the key is for.",
			examples: ["Publishes deploys from the CI pipeline"],
		}),
	),
	expires_in_seconds: Schema.optionalKey(
		Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)).annotate({
			description: "Optional lifetime in seconds. Omit for a key that never expires.",
			examples: [7_776_000],
		}),
	),
	kind: Schema.optionalKey(
		CreatableApiKeyKind.annotate({
			description: "Key type. Defaults to `standard`.",
			examples: ["standard"],
		}),
	),
	scopes: Schema.optionalKey(
		Schema.Array(V2Scope).annotate({
			description:
				"Scopes to restrict the key to. Omit for a key with full access to the organization.",
			examples: [["dashboards:read", "alerts:write"]],
		}),
	),
}).annotate({
	identifier: "ApiKeyCreateParams",
	title: "API Key create parameters",
	description: "Request body for creating an API key.",
	examples: [
		wireExample({
			name: "ci-pipeline",
			description: "Publishes deploys from the CI pipeline",
			expires_in_seconds: 7_776_000,
			kind: "standard",
			scopes: ["dashboards:read", "alerts:write"],
		}),
	],
})
export type V2ApiKeyCreateParams = typeof V2ApiKeyCreateParams.Type

const apiKeyNotFound = publicError(ApiKeyNotFoundError)
const apiKeyPersistence = publicError(ApiKeyPersistenceError)

const ApiKeyList = ListOf(V2ApiKey).annotate({
	identifier: "ApiKeyList",
	title: "API key list",
	description: "A cursor-paginated page of API keys.",
})

export class V2ApiKeysApiGroup extends HttpApiGroup.make("apiKeys")
	.add(
		HttpApiEndpoint.get("list", "/", {
			query: ListQuery,
			success: ApiKeyList,
			error: [V2ParameterInvalid.schema, V2InsufficientPermissions.schema, apiKeyPersistence],
		})
			.annotate(EndpointAccess, [
				"personal",
				handlerChecks(
					"telemetry:read",
					"api_keys:manage",
					"api_keys:create_restricted",
					"api_keys:create_mcp",
				),
			])
			.annotateMerge(
				OpenApi.annotations({
					identifier: "listApiKeys",
					summary: "List API keys",
					description:
						"Returns your organization's API keys, most recently created first. Cursor-paginated. Requires the `api_keys:read` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.post("create", "/", {
			payload: V2ApiKeyCreateParams,
			success: V2ApiKeyWithSecret,
			error: [V2InsufficientPermissions.schema, apiKeyPersistence],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "createApiKey",
				summary: "Create an API key",
				description:
					"Creates an API key and returns it **with its one-time `secret`** — store the secret securely, it cannot be retrieved later. Requires the `api_keys:write` scope and an org-admin role, except that an engineer may create a restricted key within the scopes they can use, and a member an MCP key. A key with scopes can only create keys within its own scopes, never an MCP key, and a key that expires can only create keys that expire no later than it does.",
			}),
		),
	)
	.add(
		HttpApiEndpoint.get("retrieve", "/:id", {
			params: { id: ApiKeyPublicId },
			success: V2ApiKey,
			error: [V2InsufficientPermissions.schema, apiKeyNotFound, apiKeyPersistence],
		})
			.annotate(EndpointAccess, [
				"personal",
				handlerChecks(
					"telemetry:read",
					"api_keys:manage",
					"api_keys:create_restricted",
					"api_keys:create_mcp",
				),
			])
			.annotateMerge(
				OpenApi.annotations({
					identifier: "getApiKey",
					summary: "Retrieve an API key",
					description:
						"Returns a single API key by its `key_…` ID (without the secret). Requires the `api_keys:read` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.post("roll", "/:id/roll", {
			params: { id: ApiKeyPublicId },
			success: V2ApiKeyWithSecret,
			error: [V2InsufficientPermissions.schema, apiKeyNotFound, apiKeyPersistence],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "rollApiKey",
				summary: "Roll an API key",
				description:
					"Revokes the existing key and creates a replacement with a new `key_…` ID and one-time `secret`, preserving its name, description, kind, and scopes. Requires the `api_keys:write` scope and an org-admin role, except that an engineer may roll a standard key they created with no more access than their role has. An API key can't roll a key that has more access or a later expiry than its own.",
			}),
		),
	)
	.add(
		HttpApiEndpoint.delete("revoke", "/:id", {
			params: { id: ApiKeyPublicId },
			success: V2ApiKeyMutationResponse,
			error: [V2InsufficientPermissions.schema, apiKeyNotFound, apiKeyPersistence],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "revokeApiKey",
				summary: "Revoke an API key",
				description:
					"Permanently revokes an API key and returns the final object. A revoked key can no longer authenticate. Requires the `api_keys:write` scope and an org-admin role, except that a member may revoke an MCP key they created or a device key their own app minted, and an engineer a standard key they created. A key with scopes can only revoke keys within its own scopes, never a key without scopes.",
			}),
		),
	)
	.prefix("/v2/api_keys")
	.middleware(AuthorizationV2)
	.annotateMerge(
		OpenApi.annotations({
			title: "API Keys",
			description:
				"Programmatic credentials for the Maple API. Create scoped keys, list and retrieve them, roll their secrets, and revoke them. Creating, rolling, and revoking keys needs an org admin, except that engineers can manage the restricted keys they create, and members can create MCP keys and revoke their own MCP and device keys; a key's `secret` is returned only when it is created or rolled.",
		}),
	)
	// A restricted key also takes the permission behind each scope it carries (`apiKeyScopeFamilies`).
	.annotate(
		EndpointAccess,
		handlerChecks("api_keys:manage", "api_keys:create_restricted", "api_keys:create_mcp"),
	) {}
