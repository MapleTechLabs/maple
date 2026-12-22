import { assert, describe, it } from "@effect/vitest"
import * as Policy from "@maple/domain/policy"
import { ConfigProvider, Effect, Layer, Schema, Array as Arr } from "effect"
import { OrgId, RoleName, UserId } from "@maple/domain/http"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { EdgeCacheServiceLive } from "@maple/backend-platform/CacheBackendLive"
import { useFreshTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { IngestRuleService } from "@maple/backend-core/org/IngestRuleService"
import { CurrentMcpTenant } from "../tenant"
import { parameterOfProblem, previewNotes, previewOver, registerIngestRuleTools } from "./ingest-rules"
import { executeRegisteredMcpToolUnscoped } from "./registry"
import type { McpToolError, McpToolRegistrar } from "./types"
import type { McpToolRequirements } from "./runtime-services"
import { unimplementedMcpToolServices } from "../../../test/mcp/unimplemented-tool-services"

const freshDb = useFreshTestDb()

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3474",
			MCP_PORT: "3475",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
		}),
	)

/** A tool call's raw arguments, decoded by the tool's own parameter schema. */
type ToolParams = Readonly<Record<string, unknown>>
type Invoke = (params: ToolParams) => Effect.Effect<unknown, McpToolError, McpToolRequirements>

const tools = () => {
	const handlers = new Map<string, Invoke>()
	const registrar: McpToolRegistrar = {
		define: (spec) => {
			handlers.set(spec.name, (params) =>
				Schema.decodeEffect(spec.parameters)(params).pipe(Effect.orDie, Effect.flatMap(spec.handler)),
			)
		},
		// A family's action is called here as `<family> <action>`.
		family: (spec) => {
			const builder: ReturnType<McpToolRegistrar["family"]> = {
				action: (name, action) => {
					handlers.set(`${spec.name} ${name}`, (params) =>
						Schema.decodeEffect(action.parameters)(params).pipe(
							Effect.orDie,
							Effect.flatMap(action.handler),
						),
					)
					return builder
				},
			}
			return builder
		},
	}
	registerIngestRuleTools(registrar)
	return (name: string, params: ToolParams) => {
		const handler = handlers.get(name)
		assert.isDefined(handler)
		return handler === undefined ? Effect.die("unregistered") : handler(params)
	}
}

const layerFor = (testDb: TestDb, roles: ReadonlyArray<string>) =>
	Layer.mergeAll(
		unimplementedMcpToolServices,
		IngestRuleService.layer,
		Layer.succeed(CurrentMcpTenant, {
			orgId: Schema.decodeSync(OrgId)("org_mcp_rules"),
			userId: Schema.decodeSync(UserId)("user_mcp_rules"),
			roles: Arr.map(roles, (role) => Schema.decodeSync(RoleName)(role)),
			permissions: Policy.grantsOf(Arr.map(roles, (role) => Schema.decodeSync(RoleName)(role))),
			authMode: "self_hosted",
		}),
	).pipe(
		Layer.provide(Layer.mergeAll(testDb.layer, EdgeCacheServiceLive)),
		Layer.provideMerge(EnvTestLive),
		Layer.provide(testConfig()),
	)

const dropDebug = {
	name: "Drop debug logs",
	signals: ["logs"],
	conditions: [{ field: "severity", op: "lt", value: "info" }],
	rule_action: { type: "drop", keep_percent: 0 },
}

describe("ingest rule MCP tools", () => {
	it.effect("an admin creates, finds by name, updates and deletes a rule", () =>
		Effect.gen(function* () {
			{
				const call = tools()
				yield* Effect.gen(function* () {
					const created = yield* call("manage_ingest_rule create", dropDebug)
					assert.deepInclude(created, { action: "created" })
					const listed = yield* call("list_ingest_rules", {})
					assert.deepEqual(
						Arr.map(
							Schema.decodeUnknownSync(
								Schema.Struct({
									rules: Schema.Array(Schema.Struct({ summary: Schema.String })),
								}),
							)(listed).rules,
							(rule) => rule.summary,
						),
						["Drop logs where severity is below info"],
					)
					const updated = yield* call("manage_ingest_rule update", {
						rule: "Drop debug logs",
						enabled: false,
					})
					assert.deepNestedInclude(updated, { "rule.enabled": false })
					yield* call("manage_ingest_rule delete", { rule: "Drop debug logs", confirm: true })
					assert.deepEqual(yield* call("list_ingest_rules", {}), { rules: [] })
				}).pipe(Effect.provide(layerFor(freshDb(), ["org:admin"])))
			}
			{
				// refuses writes from a member and names invalid rules as input errors
				const call = tools()
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const refused = yield* executeRegisteredMcpToolUnscoped(
						"manage_ingest_rule",
						{ action: "create", ...dropDebug },
						"mcp",
					).pipe(Effect.flip)
					assert.deepInclude(refused, {
						_tag: "@maple/mcp/errors/McpAuthInvalidError",
						message: Policy.denialFor("ingest_rules:manage").message,
					})
				}).pipe(
					Effect.provide(layerFor(testDb, ["org:member"])),
					Effect.andThen(
						Effect.gen(function* () {
							const invalid = yield* call("manage_ingest_rule create", {
								...dropDebug,
								conditions: [],
							}).pipe(Effect.flip)
							assert.strictEqual(invalid._tag, "@maple/mcp/errors/McpInvalidInputError")
							assert.include(invalid.message, "a drop rule needs at least one condition")
						}).pipe(Effect.provide(layerFor(testDb, ["org:admin"]))),
					),
				)
			}
			{
				// a draft for metrics reports why it cannot be previewed instead of querying
				const call = tools()
				yield* Effect.gen(function* () {
					const preview = yield* call("preview_ingest_rule", {
						signals: ["metrics"],
						conditions: [{ field: "name", op: "prefix", value: "process." }],
						rule_action: { type: "drop", keep_percent: 0 },
					})
					assert.deepInclude(preview, {
						sampled: 0,
						problems: ["metrics rules cannot be previewed"],
					})
				}).pipe(Effect.provide(layerFor(freshDb(), [])))
			}
			{
				// refuses to preview a rule against a signal it does not target
				const call = tools()
				yield* Effect.gen(function* () {
					const preview = yield* call("preview_ingest_rule", {
						signals: ["logs"],
						conditions: [{ field: "severity", op: "lt", value: "info" }],
						rule_action: { type: "drop", keep_percent: 0 },
						signal: "traces",
					})
					assert.deepInclude(preview, {
						sampled: 0,
						problems: ["the rule does not apply to traces; pick one of logs"],
					})
				}).pipe(Effect.provide(layerFor(freshDb(), [])))
			}
			{
				// never suggests a signal the preview cannot sample
				const call = tools()
				yield* Effect.gen(function* () {
					const preview = yield* call("preview_ingest_rule", {
						signals: ["metrics"],
						conditions: [{ field: "name", op: "prefix", value: "process." }],
						rule_action: { type: "drop", keep_percent: 0 },
						signal: "logs",
					})
					assert.deepInclude(preview, {
						problems: ["the rule does not apply to logs, and metrics rules cannot be previewed"],
					})
				}).pipe(Effect.provide(layerFor(freshDb(), [])))
			}
			{
				// refuses to preview span_kind conditions it cannot see
				const call = tools()
				yield* Effect.gen(function* () {
					const preview = yield* call("preview_ingest_rule", {
						signals: ["traces"],
						conditions: [{ field: "span_kind", op: "in", values: ["internal"] }],
						rule_action: { type: "drop", keep_percent: 0 },
					})
					assert.deepInclude(preview, {
						sampled: 0,
						problems: [
							"span_kind conditions cannot be previewed here; use the preview in Settings > Ingestion",
						],
					})
				}).pipe(Effect.provide(layerFor(freshDb(), [])))
			}
		}),
	)

	it("counts what a draft would drop and redact, with examples", () => {
		const log = (body: string, severityNumber: number) => ({
			signal: "logs" as const,
			resource: { "service.name": "api" },
			attributes: { "user.email": "a@b.co" },
			body,
			severityNumber,
		})
		const drop = previewOver(
			{
				signals: ["logs"],
				conditions: [{ field: "severity", op: "lt", value: "info" }],
				action: { _tag: "drop", keepPercent: 0 },
			},
			[log("noise", 5), log("kept", 9), log("noise", 1)],
		)
		assert.deepInclude(drop, { sampled: 3, dropped: 2, redactedRecords: 0 })
		assert.deepEqual(
			Arr.map(drop.examples, (example) => [example.outcome, example.label]),
			[
				["dropped", "noise"],
				["dropped", "noise"],
			],
		)
		const redact = previewOver(
			{
				signals: ["logs"],
				conditions: [],
				action: {
					_tag: "redact",
					keys: [],
					detectors: ["email"],
					patterns: [],
					scopes: ["attributes"],
					method: "mask",
				},
			},
			[log("a", 9), log("b", 9)],
		)
		assert.deepInclude(redact, { dropped: 0, redactedRecords: 2, redactedValues: 2 })
		assert.deepEqual(redact.examples[0]?.changes, ["user.email -> [REDACTED:email]"])
		const bodyOnly = previewOver(
			{
				signals: ["logs"],
				conditions: [],
				action: {
					_tag: "redact",
					keys: [],
					detectors: ["email"],
					patterns: [],
					scopes: ["body"],
					method: "mask",
				},
			},
			[log("user a@b.co failed", 9)],
		)
		assert.deepEqual(bodyOnly.examples[0]?.label, "user [REDACTED:email] failed")
		assert.notInclude(JSON.stringify(bodyOnly), "a@b.co")
		const nested = previewOver(
			{
				signals: ["logs"],
				conditions: [],
				action: {
					_tag: "redact",
					keys: [],
					detectors: ["email"],
					patterns: [],
					scopes: ["attributes"],
					method: "mask",
				},
			},
			[{ ...log("a", 9), attributes: { user: { email: "a@b.co" } } }],
		)
		assert.deepEqual(nested.examples[0]?.changes, ['user -> {"email":"[REDACTED:email]"}'])
		const structuredBody = previewOver(
			{
				signals: ["logs"],
				conditions: [],
				action: {
					_tag: "redact",
					keys: [],
					detectors: ["email"],
					patterns: [],
					scopes: ["body"],
					method: "mask",
				},
			},
			[{ ...log("a", 9), body: { user: { email: "a@b.co" } } }],
		)
		assert.deepEqual(structuredBody.examples[0]?.changes, ['body: {"user":{"email":"[REDACTED:email]"}}'])
	})

	it("counts what a parse draft would extract and where it fails, failures first", () => {
		{
			const log = (body: string) => ({
				signal: "logs" as const,
				resource: { "service.name": "api" },
				attributes: {},
				body,
			})
			const preview = previewOver(
				{
					signals: ["logs"],
					conditions: [],
					action: {
						_tag: "parse",
						steps: [
							{ _tag: "grok", source: "body", pattern: "%{WORD:method} %{INT:status:int}" },
						],
					},
				},
				[log("GET 200"), log("no numbers here")],
			)
			assert.deepInclude(preview, { sampled: 2, parsed: 2, parseFailed: 1, dropped: 0 })
			assert.deepEqual(
				Arr.map(preview.examples, (example) => [example.outcome, example.changes]),
				[
					["parse_failed", ["maple.parse.error = grok: no match"]],
					["parsed", ["method = GET", "status = 200"]],
				],
			)
		}
		{
			// lists parsed fields named like Object methods
			const preview = previewOver(
				{
					signals: ["logs"],
					conditions: [],
					action: { _tag: "parse", steps: [{ _tag: "json", source: "body", prefix: "" }] },
				},
				[
					{
						signal: "logs" as const,
						resource: {},
						attributes: {},
						body: '{"constructor":"x","toString":"y"}',
					},
				],
			)
			assert.deepEqual(preview.examples[0]?.changes, ["constructor = x", "toString = y"])
		}
		{
			// reports a removed attribute named like an Object method
			const preview = previewOver(
				{
					signals: ["logs"],
					conditions: [],
					action: {
						_tag: "redact",
						keys: ["toString"],
						detectors: [],
						patterns: [],
						scopes: ["attributes"],
						method: "remove",
					},
				},
				[{ signal: "logs" as const, resource: {}, attributes: { toString: "secret" }, body: "hi" }],
			)
			assert.deepEqual(preview.examples[0]?.changes, ["toString: removed"])
		}

		// names the argument a validation problem is about
		assert.deepEqual(
			Arr.map(
				[
					"condition 1: attribute needs a key",
					"a drop rule needs at least one condition",
					"pick at least one signal",
					"the name must be 1 to 120 characters",
					"position is a whole number from 0 to 10000",
					"pattern 1: lookaround is not supported",
				],
				parameterOfProblem,
			),
			["conditions", "conditions", "signals", "name", "position", "rule_action"],
		)

		{
			// notes that span event redactions are not counted, only when the rule redacts events
			const redactIn = (scopes: ReadonlyArray<"attributes" | "events">) => ({
				signals: ["traces" as const],
				conditions: [],
				action: {
					_tag: "redact" as const,
					keys: [],
					detectors: ["email" as const],
					patterns: [],
					scopes,
					method: "mask" as const,
				},
			})
			assert.lengthOf(previewNotes(redactIn(["attributes", "events"]), "traces"), 1)
			assert.deepEqual(previewNotes(redactIn(["attributes"]), "traces"), [])
			assert.deepEqual(previewNotes(redactIn(["events"]), "logs"), [])
		}
	})
})
