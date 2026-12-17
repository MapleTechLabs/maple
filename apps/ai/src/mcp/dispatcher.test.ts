import { assert, describe, expect, it } from "@effect/vitest"
import * as Policy from "@maple/domain/policy"
import { ANONYMOUS_CONNECTOR_GRANTS } from "@maple/domain/chat-session"
import { Context, Effect, Layer, Option, Schema, Tracer, Array as Arr, String as Str } from "effect"
import type { McpToolNotFoundError } from "@maple/domain/mcp-tool-contract"
import { ActorId } from "@maple/primitives"
import { familyActionOf, invalidInputText, McpToolExecutor } from "./dispatcher"
import { EdgeCacheService, makeEdgeCacheService, makeMemoryBackend } from "@maple/cache"
import { listMcpTools } from "./tool-descriptors-render"
import { MCP_ANTICIPATED_ERROR_IDENTIFIERS, recordExpectedMcpFailure } from "./expected-failures"
import {
	inputSchemaOf,
	mapleToolCatalog,
	mapleToolCatalogFor,
	toInputSchema,
	toOutputSchema,
} from "./tools/registry"
import type { McpToolRuntimeRequirements } from "./tools/runtime-services"
import { McpInvalidInputError } from "./tools/types"
import type { TenantContext } from "@maple/domain/http"
import { AuditLogService, makeMemoryAuditLog } from "@maple/backend/services/audit/AuditLogService"
import { CurrentDataScope, effectiveDataScope } from "@maple/backend/services/warehouse/data-scope"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { makeWarehouseServiceStub } from "@maple/backend/testing/warehouse-test-support"
import { WarehouseQueryError } from "@maple/domain"
import { RepoSandboxService } from "@maple/backend/services/sandbox/RepoSandboxService"
import { ExternalDataSourceService } from "@maple/backend/services/data-sources/ExternalDataSourceService"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import {
	type ConnectedSourceRepository,
	VcsSourceService,
} from "@maple/backend/services/integrations/vcs/VcsSourceService"

const TENANT: TenantContext = {
	orgId: "org_test" as TenantContext["orgId"],
	userId: "user_test" as TenantContext["userId"],
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
}

/** A turn answered in an external channel: no Maple user, an agent actor, and who asked. */
const CONNECTOR_TENANT: TenantContext = {
	...TENANT,
	userId: "chat-connector" as TenantContext["userId"],
	actorId: Schema.decodeSync(ActorId)("00000000-0000-4000-8000-00000000c0de"),
	turnOrigin: {
		kind: "connector",
		connectorId: "testchat",
		workspaceId: "w1",
		externalUserId: "u-1",
		displayName: "Ada",
	},
}

// The executor acquires these at construction; no case here prepares a repository.
/** A fresh in-memory edge cache per executor, for the repeat guard. */
const memoryEdgeCache = Layer.sync(EdgeCacheService, () => makeEdgeCacheService(makeMemoryBackend()))

const unusedRepositoryServices = Layer.mergeAll(
	memoryEdgeCache,
	Layer.mock(RepoSandboxService, {}),
	Layer.mock(VcsSourceService, {}),
	Layer.mock(ExternalDataSourceService, {}),
	OrganizationFeatureFlagsService.allEnabled,
)

// These cases stop at registry lookup/schema decoding, before a tool service is read.
const makeValidationExecutor = McpToolExecutor.make.pipe(
	// Every tool call is audited, so the executor needs the audit service even here.
	Effect.provide(
		Context.make(AuditLogService, makeMemoryAuditLog()) as Context.Context<McpToolRuntimeRequirements>,
	),
	Effect.provide(unusedRepositoryServices),
)

const makeRecordingTracer = () => {
	const spans: Array<Tracer.NativeSpan> = []
	const tracer = Tracer.make({
		span(options) {
			const span = new Tracer.NativeSpan(options)
			spans.push(span)
			return span
		},
	})
	return { spans, tracer }
}

describe("familyActionOf", () => {
	it("names the action a family call asks for, under its own name or a retired one", () => {
		expect(familyActionOf("manage_slo", { action: "Update", slo: "Checkout" })).toBe("update")
		// Spelled as the call itself forgives it.
		expect(familyActionOf("manage_oncall_schedule", { action: "Add Override" })).toBe("add_override")
		expect(familyActionOf("delete_slo", { slo: "Checkout", confirm: true })).toBe("delete")
	})

	it("names nothing a family does not have, since the value is the caller's text", () => {
		expect(familyActionOf("manage_slo", { action: "drop everything" })).toBeUndefined()
		expect(familyActionOf("manage_slo", { slo: "Checkout" })).toBeUndefined()
		expect(familyActionOf("run_sql", { action: "create" })).toBeUndefined()
	})
})

describe("invalidInputText", () => {
	it("lists the calls a refusal suggests, after the reason", () => {
		const text = invalidInputText(
			new McpInvalidInputError({
				message: "the default rule cannot be scoped",
				parameter: "services",
				next: [{ tool: "create_alert_rule", args: { signal_type: "anomaly" }, why: "a scoped rule" }],
			}),
		)
		expect(text).toBe(
			'Invalid input (`services`): the default rule cannot be scoped\nNext:\n- `create_alert_rule signal_type="anomaly"`: a scoped rule',
		)
	})
})

describe("MCP dispatcher", () => {
	it("publishes an object input schema for every tool", () => {
		// Strict MCP clients (the Vercel AI SDK's `tools/list` validator) drop the
		// WHOLE connection when any tool's inputSchema.type is not "object" — the
		// offending tool names are collected so a failure names them.
		const invalidSchemas = Arr.filter(
			Arr.map(mapleToolCatalog, (definition) => ({
				name: definition.name,
				type: toInputSchema(definition.schema).type,
			})),
			({ type }) => type !== "object",
		)

		expect(invalidSchemas).toEqual([])
	})

	it.effect("publishes the same names, descriptions, and schemas used by HTTP MCP", () =>
		Effect.gen(function* () {
			const descriptors = yield* listMcpTools
			expect(
				Arr.map(descriptors, ({ name, description, inputSchema }) => ({
					name,
					description,
					inputSchema,
				})),
			).toEqual(
				Arr.map(mapleToolCatalogFor("mcp"), (definition) => ({
					name: definition.name,
					description: definition.description,
					inputSchema: inputSchemaOf(definition),
				})),
			)
		}),
	)

	it.effect("publishes an output schema and annotations for every tool declared with define", () =>
		Effect.gen(function* () {
			const byName = new Map(
				Arr.map(yield* listMcpTools, (descriptor) => [descriptor.name, descriptor]),
			)
			for (const definition of mapleToolCatalogFor("mcp")) {
				const descriptor = byName.get(definition.name)
				if (definition.outputSchema === undefined) continue
				expect(descriptor?.outputSchema, definition.name).toEqual(
					toOutputSchema(definition.outputSchema),
				)
				expect(descriptor?.annotations?.readOnlyHint, definition.name).toBe(
					definition.hints?.readOnly,
				)
				expect(descriptor?.title, definition.name).toBe(definition.title)
				expect(descriptor?.annotations?.title, definition.name).toBe(definition.title)
			}
		}),
	)

	describe("tool audience", () => {
		// The sandbox and GitHub tools read the org's source, commits and CI, and the pull
		// request tools act on the org's behalf. A third-party MCP client sees none of them.
		const AGENT_TOOLS = [
			"sandbox_grep",
			"sandbox_list_files",
			"sandbox_read_file",
			"sandbox_exec",
			"list_source_repositories",
			"search_source_code",
			"read_source_file",
			"ci_runs",
			"compare_commits",
		]
		const INTERNAL_TOOLS = ["pr_changed_files", "pr_context", "pr_file_diff", ...AGENT_TOOLS]

		it("keeps the sandbox tools agent-only and the pull request tools internal", () => {
			const agent = Arr.map(
				Arr.filter(mapleToolCatalog, (d) => d.audience === "agent"),
				(d) => d.name,
			)
			const internal = Arr.map(
				Arr.filter(mapleToolCatalog, (d) => d.audience === "internal"),
				(d) => d.name,
			)
			expect(agent.sort()).toEqual([...AGENT_TOOLS].sort())
			expect(internal.sort()).toEqual(["pr_changed_files", "pr_context", "pr_file_diff"])
		})

		it("offers the bot the sandbox but not the pull request tools", () => {
			const bot = new Set(Arr.map(mapleToolCatalogFor("bot"), (d) => d.name))
			expect(Arr.filter(AGENT_TOOLS, (name) => !bot.has(name))).toEqual([])
			expect(
				Arr.filter(["pr_changed_files", "pr_context", "pr_file_diff"], (name) => bot.has(name)),
			).toEqual([])
		})

		it.effect("does not list an internal tool on the public transport", () =>
			Effect.gen(function* () {
				const listed = new Set(Arr.map(yield* listMcpTools, (descriptor) => descriptor.name))
				expect(Arr.filter(INTERNAL_TOOLS, (name) => listed.has(name))).toEqual([])
				// The agents' catalogs still carry them.
				const chat = new Set(Arr.map(mapleToolCatalogFor("chat"), (d) => d.name))
				const workflow = new Set(Arr.map(mapleToolCatalogFor("workflow"), (d) => d.name))
				expect(Arr.filter(INTERNAL_TOOLS, (name) => !chat.has(name) || !workflow.has(name))).toEqual(
					[],
				)
			}),
		)

		it.effect("refuses an internal tool from the public transport as an unknown tool", () =>
			Effect.gen(function* () {
				const executor = yield* makeValidationExecutor
				const error = yield* Effect.flip(
					executor.execute(
						TENANT,
						"sandbox_exec",
						{ repository: "acme/app", command: "git", args: ["log"] },
						"mcp",
					) as Effect.Effect<never, McpToolNotFoundError>,
				)
				// Same answer as a name that was never registered, so probing cannot
				// tell the two apart.
				expect(error._tag).toBe("@maple/mcp/ToolNotFoundError")
				expect(error.toolName).toBe("sandbox_exec")
			}),
		)

		it.effect("dispatches the same tool for an internal surface", () =>
			Effect.gen(function* () {
				const executor = yield* makeValidationExecutor
				// Empty input stops at schema decoding, after the audience check and
				// before the handler reads a sandbox service this executor lacks.
				const result = yield* executor.execute(TENANT, "sandbox_exec", {}, "chat")
				expect(result.isError).toBe(true)
				expect(result.content[0]?.text).toContain("Invalid parameters")
			}),
		)

		// Reads an unnamed asker is not given: connected systems, SQL, end users, sessions, agents.
		const WITHHELD_READS = [
			"query_data_source",
			"list_data_sources",
			"run_sql",
			"list_users",
			"inspect_user",
			"search_sessions",
			"get_session_transcript",
			"get_agent_session_transcript",
			"list_integrations",
			"get_dashboard",
		]

		it("offers a turn nobody is named on telemetry reads and nothing that changes data", () => {
			const anonymous = new Set(Arr.map(mapleToolCatalogFor("bot_anonymous"), (d) => d.name))
			expect(Arr.filter([...WITHHELD_READS, ...INTERNAL_TOOLS], (name) => anonymous.has(name))).toEqual(
				[],
			)
			const changes = Arr.filter(mapleToolCatalog, (d) => !d.hints.readOnly)
			expect(changes.length).toBeGreaterThan(0)
			expect(Arr.filter(changes, (d) => anonymous.has(d.name))).toEqual([])
			expect(anonymous.has("search_traces")).toBe(true)
			// A linked asker, and a key on the public transport, still get the withheld reads.
			const bot = new Set(Arr.map(mapleToolCatalogFor("bot"), (d) => d.name))
			const mcp = new Set(Arr.map(mapleToolCatalogFor("mcp"), (d) => d.name))
			expect(Arr.filter(WITHHELD_READS, (name) => !bot.has(name) || !mcp.has(name))).toEqual([])
		})

		it("offers that surface only tools a turn nobody is named on may call", () => {
			const needing = Arr.filter(
				mapleToolCatalogFor("bot_anonymous"),
				(tool) =>
					tool.permission !== null &&
					!Arr.every(Arr.ensure(tool.permission), (one) =>
						Policy.can(ANONYMOUS_CONNECTOR_GRANTS, one),
					),
			)
			expect(Arr.map(needing, (tool) => tool.name)).toEqual([])
		})

		it.effect("refuses by name, as an unknown tool, every tool that surface does not list", () =>
			Effect.gen(function* () {
				const executor = yield* makeValidationExecutor
				const listed = new Set(Arr.map(mapleToolCatalogFor("bot_anonymous"), (d) => d.name))
				const unlisted = Arr.filter(mapleToolCatalog, (d) => !listed.has(d.name))
				expect(unlisted.length).toBeGreaterThan(listed.size)
				// Refused before the handler, so this needs none of the services this executor lacks.
				const answers = yield* Effect.forEach(unlisted, (tool) =>
					executor.execute(TENANT, tool.name, {}, "bot_anonymous").pipe(
						Effect.as("ran"),
						Effect.catchTag("@maple/mcp/ToolNotFoundError", (error) =>
							Effect.succeed(error.message),
						),
					),
				)
				expect(Arr.filter(unlisted, (_tool, index) => answers[index] === "ran")).toEqual([])
				// The names it is told about instead are only ones it may call.
				const suggested = (message: string | undefined, asked: string) =>
					Arr.filter(
						unlisted,
						(other) =>
							other.name !== asked && new RegExp(`\\b${other.name}\\b`).test(message ?? ""),
					)
				expect(Arr.flatMap(unlisted, (tool, index) => suggested(answers[index], tool.name))).toEqual(
					[],
				)
			}),
		)

		it.effect("still dispatches a telemetry tool on that surface", () =>
			Effect.gen(function* () {
				const executor = yield* makeValidationExecutor
				// Empty input stops at schema decoding, which is past the surface check.
				const result = yield* executor.execute(TENANT, "inspect_trace", {}, "bot_anonymous")
				expect(result.content[0]?.text).toContain("Invalid parameters")
			}),
		)
	})

	it("normalizes an empty Struct root and rejects a non-object root", () => {
		// Effect emits `{ anyOf: [{type:"object"},{type:"array"}] }` — no `type` —
		// for a no-parameter tool; that exact shape is normalized.
		expect(toInputSchema(Schema.Struct({}))).toEqual({
			type: "object",
			properties: {},
			additionalProperties: false,
		})

		// Anything else with a non-object root has parameters an empty object
		// schema would erase, so registration fails loudly instead.
		expect(() => toInputSchema(Schema.Literals(["a", "b"]))).toThrow(/object root/)
		expect(() => toInputSchema(Schema.Array(Schema.String))).toThrow(/object root/)
	})

	it.effect("returns MCP validation feedback for invalid model tool input", () =>
		Effect.gen(function* () {
			const executor = yield* makeValidationExecutor
			const result = yield* executor.execute(TENANT, "inspect_trace", {}, "mcp")
			expect(result.isError).toBe(true)
			expect(result.content[0]?.text).toContain("Invalid parameters")
			expect(result.content[0]?.text).toContain("inspect_trace")
		}),
	)

	it.effect("fails unknown RPC tool names with a typed error", () =>
		Effect.gen(function* () {
			const executor = yield* makeValidationExecutor
			const error = yield* Effect.flip(
				executor.execute(TENANT, "not_a_maple_tool", {}, "mcp") as Effect.Effect<
					never,
					McpToolNotFoundError
				>,
			)
			expect(error._tag).toBe("@maple/mcp/ToolNotFoundError")
			expect(error.toolName).toBe("not_a_maple_tool")
			expect(error.message).toContain("tools/list")
		}),
	)

	it.effect("names the tools an unknown name most likely meant", () =>
		Effect.gen(function* () {
			const executor = yield* makeValidationExecutor
			const error = yield* Effect.flip(
				executor.execute(TENANT, "uptime_monitors", {}, "mcp") as Effect.Effect<
					never,
					McpToolNotFoundError
				>,
			)
			expect(error.message).toContain("Did you mean `list_uptime_monitors`")
		}),
	)

	// On /mcp the visibility gate hides these tools first; this is the registry's own refusal.
	it.effect("answers a read-only key's write call as a permission problem, not a bug", () =>
		Effect.gen(function* () {
			const executor = yield* makeValidationExecutor
			const result = yield* executor.execute(
				{ ...TENANT, readOnly: true },
				"create_alert_rule",
				{},
				"mcp",
			)
			expect({
				isError: result.isError,
				category: result.failureCategory,
				lead: Str.startsWith("Permission denied:")(result.content[0]?.text ?? ""),
				bugHint: Str.includes("send_maple_feedback")(result.content[0]?.text ?? ""),
			}).toEqual({ isError: true, category: "permission", lead: true, bugHint: false })
		}),
	)

	// Before these attributes existed the tool name lived only in a log annotation,
	// so every usage query had to recover it from the per-handler span NAME with
	// `substring(SpanName, 9)`, and the calling surface was not recoverable at all.
	describe("tool-call attribution", () => {
		it.effect("records the tool and surface on the executor span", () =>
			Effect.gen(function* () {
				const executor = yield* makeValidationExecutor
				const { spans, tracer } = makeRecordingTracer()

				yield* executor
					.execute(TENANT, "inspect_trace", {}, "workflow")
					.pipe(Effect.withTracer(tracer))

				const executorSpan = Option.getOrUndefined(
					Arr.findFirst(spans, (s) => s.name === "McpToolExecutor.execute"),
				)
				assert.isDefined(executorSpan)
				expect(executorSpan.attributes.get("maple.mcp.tool")).toBe("inspect_trace")
				expect(executorSpan.attributes.get("maple.mcp.surface")).toBe("workflow")
			}),
		)

		it.effect(
			"makes a public MCP call an identified mcp_tool_called product event, an agent turn's not",
			() =>
				Effect.gen(function* () {
					const executor = yield* makeValidationExecutor
					const { spans, tracer } = makeRecordingTracer()
					const executorSpans = () => Arr.filter(spans, (s) => s.name === "McpToolExecutor.execute")

					yield* executor
						.execute({ ...TENANT, mcpClientName: "claude-code" }, "inspect_trace", {}, "mcp")
						.pipe(Effect.withTracer(tracer))
					yield* executor
						.execute(TENANT, "inspect_trace", {}, "chat")
						.pipe(Effect.withTracer(tracer))

					const [publicCall, agentCall] = executorSpans()
					expect(publicCall?.attributes.get("maple.product_event.name")).toBe("mcp_tool_called")
					expect(publicCall?.attributes.get("maple.product_event.user_id")).toBe("user_test")
					expect(publicCall?.attributes.get("maple.product_event.group_id")).toBe("org_test")
					expect(publicCall?.attributes.get("maple.product_event.prop.tool")).toBe("inspect_trace")
					expect(publicCall?.attributes.get("maple.product_event.prop.client")).toBe("claude-code")
					expect(agentCall?.attributes.has("maple.product_event.name")).toBe(false)
				}),
		)

		it.effect("marks a failed tool call on the dispatcher span", () =>
			Effect.gen(function* () {
				const executor = yield* makeValidationExecutor
				const { spans, tracer } = makeRecordingTracer()

				// Empty input fails schema decoding, which the dispatcher converts into
				// an in-band `isError` result rather than an error-channel failure — so
				// span STATUS stays Ok and only this attribute records the outcome.
				const result = yield* executor
					.execute(TENANT, "inspect_trace", {}, "mcp")
					.pipe(Effect.withTracer(tracer))
				expect(result.isError).toBe(true)

				const dispatchSpan = Option.getOrUndefined(
					Arr.findFirst(spans, (s) => s.name === "McpToolDispatcher.call"),
				)
				assert.isDefined(dispatchSpan)
				expect(dispatchSpan.attributes.get("maple.mcp.tool")).toBe("inspect_trace")
				expect(dispatchSpan.attributes.get("result.isError")).toBe(true)
			}),
		)

		// A failure message can quote a whole SQL statement; the span keeps a bounded prefix.
		it.effect("caps the failure message it puts on the span", () =>
			Effect.gen(function* () {
				const { spans, tracer } = makeRecordingTracer()
				const message = `SQL rejected: ${Str.repeat(5_000)("x")}`
				yield* recordExpectedMcpFailure(
					{ _tag: "@maple/mcp/errors/McpInvalidInputError", message },
					"Invalid tool input",
				).pipe(Effect.withSpan("probe"), Effect.withTracer(tracer))

				const recorded = String(
					Option.getOrUndefined(Arr.findFirst(spans, (s) => s.name === "probe"))?.attributes.get(
						"maple.mcp.error.message",
					),
				)
				expect(recorded.length).toBeLessThan(message.length)
				expect(Str.startsWith(recorded)(message)).toBe(true)
			}),
		)

		// Expected 4xx (bad parameters, bad credentials) must not be Error spans —
		// only 5xx is, per CLAUDE.md. Prod was recording `@maple/mcp/decode-error`
		// and `McpAuthInvalidError` as Error status + exception events.
		it.effect("records an expected 4xx as span attributes and a Warn log, not an error", () =>
			Effect.gen(function* () {
				const executor = yield* makeValidationExecutor
				const { spans, tracer } = makeRecordingTracer()

				yield* executor.execute(TENANT, "inspect_trace", {}, "mcp").pipe(Effect.withTracer(tracer))

				const dispatchSpan = Option.getOrUndefined(
					Arr.findFirst(spans, (s) => s.name === "McpToolDispatcher.call"),
				)
				assert.isDefined(dispatchSpan)
				expect(dispatchSpan.attributes.get("error.type")).toBe("@maple/mcp/errors/McpDecodeError")
				expect(dispatchSpan.attributes.get("http.response.status_code")).toBe(400)
				expect(dispatchSpan.attributes.get("maple.mcp.error.message")).toContain("inspect_trace")

				// The inner registry span still FAILS with the decode error (the typed
				// error stays in the error channel); the SDK exporter is what turns it
				// into an Ok span, keyed off the identifier list below.
				const registrySpan = Option.getOrUndefined(
					Arr.findFirst(spans, (s) => s.name === "McpToolRegistry.execute"),
				)
				assert.isDefined(registrySpan)
				expect(MCP_ANTICIPATED_ERROR_IDENTIFIERS).toContain(dispatchSpan.attributes.get("error.type"))
			}),
		)

		it("lists both MCP auth failures as anticipated so their spans export as Ok", () => {
			// `@maple/domain/anticipated-errors` derives its set from domain HTTP
			// exports and cannot see these apps/api classes.
			expect(MCP_ANTICIPATED_ERROR_IDENTIFIERS).toEqual(
				expect.arrayContaining([
					"@maple/mcp/errors/McpAuthMissingError",
					"@maple/mcp/errors/McpAuthInvalidError",
				]),
			)
			// Genuine failures must keep their Error spans.
			expect(MCP_ANTICIPATED_ERROR_IDENTIFIERS).not.toContain(
				"@maple/mcp/errors/McpAuthUnavailableError",
			)
			expect(MCP_ANTICIPATED_ERROR_IDENTIFIERS).not.toContain("@maple/mcp/errors/McpQueryError")
		})

		// A connector turn runs under a tenant whose user id is a placeholder: the
		// entry names the connector's agent actor and the identity that asked,
		// which the executor can only know from the origin the tenant carries.
		it.effect("files a connector turn's tool call as the connector's agent", () =>
			Effect.gen(function* () {
				const audit = makeMemoryAuditLog()
				const executor = yield* McpToolExecutor.make.pipe(
					Effect.provide(
						Context.make(AuditLogService, audit) as Context.Context<McpToolRuntimeRequirements>,
					),
					Effect.provide(unusedRepositoryServices),
				)

				yield* executor.execute(CONNECTOR_TENANT, "inspect_trace", {}, "bot")

				const [entry] = yield* audit.list(TENANT.orgId, { limit: 10, offset: 0 })
				assert.isDefined(entry)
				expect(entry.actorType).toBe("agent")
				expect(entry.userId).toBeNull()
				expect(entry.source).toBe("chat_platform")
				expect(entry.metadata).toMatchObject({
					tool: "inspect_trace",
					surface: "bot",
					connector: "testchat",
					external_user_id: "u-1",
				})
			}),
		)

		// A warehouse failure is a real failure: the dispatcher span must export as Error,
		// while the caller still receives an in-band isError result.
		it.effect("fails the dispatcher span on a real query failure", () =>
			Effect.gen(function* () {
				// SAFETY: run_sql reaches only rawSqlQuery on the warehouse; no other method is called.
				const warehouse = makeWarehouseServiceStub({
					rawSqlQuery: () =>
						Effect.fail(new WarehouseQueryError({ message: "boom", pipeName: "run_sql" })),
				})
				const executor = yield* McpToolExecutor.make.pipe(
					Effect.provide(
						Context.make(AuditLogService, makeMemoryAuditLog()).pipe(
							Context.add(WarehouseQueryService, warehouse),
						) as Context.Context<McpToolRuntimeRequirements>,
					),
					Effect.provide(unusedRepositoryServices),
				)
				const { spans, tracer } = makeRecordingTracer()

				const result = yield* executor
					.execute(TENANT, "run_sql", { sql: "SELECT 1 FROM traces WHERE $__orgFilter" }, "mcp")
					.pipe(Effect.withTracer(tracer))
				expect(result.isError).toBe(true)

				const dispatchSpan = Option.getOrUndefined(
					Arr.findFirst(spans, (s) => s.name === "McpToolDispatcher.call"),
				)
				assert.isDefined(dispatchSpan)
				expect(dispatchSpan.status._tag).toBe("Ended")
				if (dispatchSpan.status._tag === "Ended")
					expect(dispatchSpan.status.exit._tag).toBe("Failure")
				expect(dispatchSpan.attributes.get("maple.mcp.error.category")).toBe("query")
				expect(dispatchSpan.attributes.get("maple.mcp.error.message")).toBe("boom")
				expect(result.content[0]?.text).toContain("report it now with `send_maple_feedback`")
			}),
		)

		it.effect("records result.isError as false for a call that succeeds", () =>
			Effect.gen(function* () {
				const executor = yield* makeValidationExecutor
				const { spans, tracer } = makeRecordingTracer()

				// `describe_warehouse_tables` reads a static catalog — no warehouse — so it
				// reaches a real result under the empty runtime context.
				yield* executor
					.execute(TENANT, "describe_warehouse_tables", {}, "rpc")
					.pipe(Effect.withTracer(tracer))

				const dispatchSpan = Option.getOrUndefined(
					Arr.findFirst(spans, (s) => s.name === "McpToolDispatcher.call"),
				)
				assert.isDefined(dispatchSpan)
				expect(dispatchSpan.attributes.get("result.isError")).toBe(false)
			}),
		)

		it.effect("runs a namespace-scoped tenant's MCP read under Namespaces([its namespaces])", () =>
			Effect.gen(function* () {
				const observed: Array<{
					readonly requestScope: Policy.DataScope
					readonly effectiveScope: Policy.DataScope
				}> = []
				const warehouse = makeWarehouseServiceStub({
					rawSqlQuery: (tenant) =>
						Effect.gen(function* () {
							observed.push({
								requestScope: yield* CurrentDataScope,
								effectiveScope: yield* effectiveDataScope(tenant),
							})
							return []
						}),
				})
				const executor = yield* McpToolExecutor.make.pipe(
					Effect.provide(
						Context.make(AuditLogService, makeMemoryAuditLog()).pipe(
							Context.add(WarehouseQueryService, warehouse),
						) as Context.Context<McpToolRuntimeRequirements>,
					),
					Effect.provide(unusedRepositoryServices),
				)
				const scopedTenant: TenantContext = {
					...TENANT,
					permissions: [Policy.SCOPED_READ, "query:sql"],
					namespaces: ["checkout"],
				}
				const scopedResult = yield* executor.execute(
					scopedTenant,
					"run_sql",
					{ sql: "SELECT 1 FROM traces WHERE $__orgFilter" },
					"mcp",
				)
				expect(scopedResult.isError).not.toBe(true)

				const unlimitedTenant: TenantContext = {
					...TENANT,
					permissions: Policy.grantsOf(["org:analyst"]),
				}
				const unlimitedResult = yield* executor.execute(
					unlimitedTenant,
					"run_sql",
					{ sql: "SELECT 1 FROM traces WHERE $__orgFilter" },
					"mcp",
				)
				expect(unlimitedResult.isError).not.toBe(true)

				expect(observed).toEqual([
					{
						requestScope: { _tag: "Namespaces", namespaces: ["checkout"] },
						effectiveScope: { _tag: "Namespaces", namespaces: ["checkout"] },
					},
					{
						requestScope: Policy.ALL_DATA,
						effectiveScope: Policy.ALL_DATA,
					},
				])
			}),
		)
	})
})

describe("McpToolExecutor repository preparation", () => {
	const connected = (fullName: string, isArchived: boolean): ConnectedSourceRepository => ({
		provider: "github",
		fullName,
		defaultBranch: "main",
		trackedBranch: "main",
		htmlUrl: `https://github.com/${fullName}`,
		isPrivate: false,
		isArchived,
		syncStatus: "ready",
		lastSyncError: null,
	})

	it.effect("prepares every unarchived connected repository through the sandbox it acquired", () => {
		const prepared: Array<{ orgId: string; repository: string }> = []
		const repositoryServices = Layer.mergeAll(
			Layer.mock(RepoSandboxService, {
				prepare: (orgId, target) =>
					Effect.sync(() => {
						prepared.push({ orgId, repository: target.repository })
					}),
			}),
			Layer.mock(VcsSourceService, {
				listRepositories: () =>
					Effect.succeed([connected("octo/shop", false), connected("octo/legacy", true)]),
			}),
			Layer.mock(ExternalDataSourceService, {}),
			OrganizationFeatureFlagsService.allEnabled,
			memoryEdgeCache,
		)

		return Effect.gen(function* () {
			const executor = yield* McpToolExecutor.make.pipe(
				Effect.provide(
					Context.make(
						AuditLogService,
						makeMemoryAuditLog(),
					) as Context.Context<McpToolRuntimeRequirements>,
				),
				Effect.provide(repositoryServices),
			)
			yield* executor.prepareConnectedRepositories(TENANT)
			assert.deepStrictEqual(prepared, [{ orgId: "org_test", repository: "octo/shop" }])
		})
	})
})
