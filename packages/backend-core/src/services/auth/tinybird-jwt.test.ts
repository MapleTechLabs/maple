import { createHmac } from "node:crypto"
import { assert, describe, it } from "@effect/vitest"
import { mintOrgReadJwt } from "./tinybird-jwt"
import { Array as Arr, Schema, String as Str } from "effect"
import { at } from "@maple/backend-testing/indexed"

const JwtHeader = Schema.Struct({ alg: Schema.String, typ: Schema.String })

const JwtPayload = Schema.Struct({
	workspace_id: Schema.String,
	name: Schema.String,
	exp: Schema.Number,
	scopes: Schema.Array(
		Schema.Struct({ type: Schema.String, resource: Schema.String, filter: Schema.String }),
	),
	limits: Schema.optionalKey(Schema.Struct({ rps: Schema.Number })),
})

/** The decoded claims of a minted token. */
const payloadOf = (jwt: string) =>
	Schema.decodeSync(Schema.fromJsonString(JwtPayload))(
		Buffer.from(at(Str.split(".")(jwt), 1), "base64url").toString("utf8"),
	)

/** The decoded header of a minted token. */
const headerOf = (jwt: string) =>
	Schema.decodeSync(Schema.fromJsonString(JwtHeader))(
		Buffer.from(at(Str.split(".")(jwt), 0), "base64url").toString("utf8"),
	)

const SIGNING_KEY = "explicit-test-signing-key"

describe("mintOrgReadJwt", () => {
	it("produces a well-formed HS256 JWT with the right header, exp, and scopes", () => {
		{
			const jwt = mintOrgReadJwt({
				signingKey: SIGNING_KEY,
				workspaceId: "ws-uuid-123",
				orgId: "org_abc",
				datasourceNames: ["traces", "logs"],
				nowSeconds: 1_000,
				ttlSeconds: 600,
			})

			const parts = Str.split(".")(jwt)
			const header = at(parts, 0)
			const payload = at(parts, 1)
			const signature = at(parts, 2)
			assert.deepStrictEqual(headerOf(jwt), { alg: "HS256", typ: "JWT" })

			const decoded = payloadOf(jwt)
			assert.strictEqual(decoded.workspace_id, "ws-uuid-123")
			assert.match(decoded.name, /^maple-raw-sql-[0-9a-f]{16}$/)
			assert.notInclude(decoded.name, "org_abc")
			assert.strictEqual(decoded.exp, 1_600)
			assert.deepStrictEqual(decoded.scopes, [
				{ type: "DATASOURCES:READ", resource: "traces", filter: "OrgId = 'org_abc'" },
				{ type: "DATASOURCES:READ", resource: "logs", filter: "OrgId = 'org_abc'" },
			])

			// Signature verifies independently against the explicit signing key.
			const expected = createHmac("sha256", SIGNING_KEY)
				.update(`${header}.${payload}`)
				.digest("base64url")
			assert.strictEqual(signature, expected)
		}
		{
			// narrows each datasource with its row filter, and leaves out one it has none for
			const jwt = mintOrgReadJwt({
				signingKey: SIGNING_KEY,
				workspaceId: "ws-uuid-123",
				orgId: "org_abc",
				datasourceNames: ["traces", "session_replay_events", "trace_list_mv"],
				rowFilters: new Map([
					["traces", "ResourceAttributes['service.namespace'] IN ('checkout')"],
					// A condition with its own OR still cannot reach past the org filter.
					["trace_list_mv", "ServiceNamespace = 'a' OR ServiceNamespace = 'b'"],
				]),
				nowSeconds: 1_000,
				ttlSeconds: 600,
			})
			const { scopes, name } = payloadOf(jwt)
			// Named apart from the org's unlimited tokens, which share `maple-raw-sql-<org>`.
			assert.match(name, /^maple-raw-sql-[0-9a-f]{16}-limited-[0-9a-f]{12}$/)
			assert.deepStrictEqual(scopes, [
				{
					type: "DATASOURCES:READ",
					resource: "traces",
					filter: "OrgId = 'org_abc' AND (ResourceAttributes['service.namespace'] IN ('checkout'))",
				},
				{
					type: "DATASOURCES:READ",
					resource: "trace_list_mv",
					filter: "OrgId = 'org_abc' AND (ServiceNamespace = 'a' OR ServiceNamespace = 'b')",
				},
			])
		}
		{
			// lists nothing when no datasource has a row filter
			const jwt = mintOrgReadJwt({
				signingKey: SIGNING_KEY,
				workspaceId: "ws-uuid-123",
				orgId: "org_abc",
				datasourceNames: ["traces", "logs"],
				rowFilters: new Map(),
				nowSeconds: 1_000,
				ttlSeconds: 600,
			})
			const { scopes } = payloadOf(jwt)
			assert.deepStrictEqual(scopes, [])
		}
		{
			// adds an org-isolated Tinybird rate-limit bucket when configured
			const tokenFor = (orgId: string) =>
				mintOrgReadJwt({
					signingKey: SIGNING_KEY,
					workspaceId: "ws-uuid-123",
					orgId,
					datasourceNames: ["traces"],
					nowSeconds: 1_000,
					ttlSeconds: 600,
					rpsLimit: 25,
				})
			const decode = (token: string) => payloadOf(token)

			const a = decode(tokenFor("org_a"))
			const b = decode(tokenFor("org_b"))
			assert.deepStrictEqual(a.limits, { rps: 25 })
			assert.deepStrictEqual(b.limits, { rps: 25 })
			assert.notStrictEqual(a.name, b.name)
		}
		{
			// escapes single quotes in the org id to prevent filter injection
			const jwt = mintOrgReadJwt({
				signingKey: SIGNING_KEY,
				workspaceId: "ws-uuid-123",
				orgId: "org_' OR 1=1 --",
				datasourceNames: ["traces"],
				nowSeconds: 0,
				ttlSeconds: 60,
			})
			const decoded = payloadOf(jwt)
			// The embedded quote is backslash-escaped, so the ClickHouse literal stays closed.
			assert.strictEqual(at(decoded.scopes, 0).filter, "OrgId = 'org_\\' OR 1=1 --'")
		}
	})

	it("stops a datasource at its read bound and leaves the others on the org filter", () => {
		{
			const jwt = mintOrgReadJwt({
				signingKey: SIGNING_KEY,
				workspaceId: "ws-uuid-123",
				orgId: "org_abc",
				datasourceNames: ["traces", "logs", "trace_index"],
				readBounds: new Map([
					["traces", { column: "Timestamp", days: 7 }],
					["trace_index", { column: "Bucket", days: 7, bucketMinutes: 5 }],
					// Not a datasource of this token: it adds no scope.
					["metrics_sum", { column: "TimeUnix", days: 7 }],
				]),
				nowSeconds: 0,
				ttlSeconds: 60,
			})
			const decoded = payloadOf(jwt)
			assert.deepStrictEqual(decoded.scopes, [
				{
					type: "DATASOURCES:READ",
					resource: "traces",
					filter: "OrgId = 'org_abc' AND Timestamp >= now() - INTERVAL 7 DAY",
				},
				{ type: "DATASOURCES:READ", resource: "logs", filter: "OrgId = 'org_abc'" },
				{
					type: "DATASOURCES:READ",
					resource: "trace_index",
					filter: "OrgId = 'org_abc' AND Bucket >= now() - INTERVAL 7 DAY - INTERVAL 5 MINUTE",
				},
			])
		}
		{
			// leaves every datasource on the bare org filter when there are no bounds
			const jwt = mintOrgReadJwt({
				signingKey: SIGNING_KEY,
				workspaceId: "ws-uuid-123",
				orgId: "org_abc",
				datasourceNames: ["traces", "logs"],
				readBounds: new Map(),
				nowSeconds: 1_000,
				ttlSeconds: 600,
			})
			const decoded = payloadOf(jwt)
			assert.deepStrictEqual(
				Arr.map(decoded.scopes, (scope) => [scope.resource, scope.filter]),
				[
					["traces", "OrgId = 'org_abc'"],
					["logs", "OrgId = 'org_abc'"],
				],
			)
		}
	})
})
