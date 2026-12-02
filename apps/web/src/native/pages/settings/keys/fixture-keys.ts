/** The Keys tab's fixture keys: one per kind and status, shared by the baselines, tests and lab. */
import { encodePublicId, PublicIdPrefixes, V2ApiKey } from "@maple/domain/http/v2"
import { Schema, String as Str } from "effect"

export const KEYS_NOW = Date.UTC(2026, 10, 20, 12, 0, 0)
export const VIEWER_ID = "user_2Nk8mXqPfR3yZ1aB4cD5eF6g"

const decode = Schema.decodeSync(V2ApiKey)

const key = (
	n: number,
	fields: Partial<{
		name: string
		description: string | null
		kind: "standard" | "mcp" | "device"
		scopes: ReadonlyArray<string> | null
		revoked: boolean
		last_used_at: string | null
		expires_at: string | null
		created_by: string | null
		created_by_email: string | null
	}>,
): V2ApiKey =>
	decode({
		id: encodePublicId(
			PublicIdPrefixes.apiKey,
			`6f1c2a4e-8d3b-4c7a-9e21-3b5d7f9a1c${Str.padStart(2, "0")(String(n))}`,
		),
		object: "api_key",
		name: "Key",
		description: null,
		key_prefix: `maple_ak_000${n}`,
		kind: "standard",
		scopes: null,
		revoked: false,
		revoked_at: fields.revoked === true ? "2026-11-10T09:00:00.000Z" : null,
		last_used_at: null,
		expires_at: null,
		created_at: "2026-10-01T12:00:00.000Z",
		created_by: VIEWER_ID,
		created_by_email: "ada@acme.test",
		...fields,
	})

/** A full-access CI key, a restricted one someone else made, an MCP key, an expiring, a revoked and a phone's key. */
export const fixtureKeys = (): ReadonlyArray<V2ApiKey> => [
	key(1, {
		name: "CI deploy",
		description: "Publishes deploys from the pipeline",
		last_used_at: "2026-11-20T11:00:00.000Z",
	}),
	key(2, {
		name: "Grafana",
		scopes: ["dashboards:read", "alerts:write"],
		created_by: "user_other",
		created_by_email: "grace@acme.test",
		expires_at: "2027-03-01T00:00:00.000Z",
	}),
	key(3, { name: "Claude Code", kind: "mcp", scopes: ["mcp:tools"] }),
	key(4, { name: "Staging", expires_at: "2026-11-23T00:00:00.000Z" }),
	key(5, { name: "Old exporter", revoked: true }),
	key(6, {
		name: "iPhone 17",
		kind: "device",
		scopes: ["telemetry:read"],
		expires_at: "2027-01-01T00:00:00.000Z",
		last_used_at: "2026-11-19T08:00:00.000Z",
	}),
]
