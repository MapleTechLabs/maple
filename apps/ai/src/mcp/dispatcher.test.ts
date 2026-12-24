import { assert, describe, expect, it } from "@effect/vitest"
import * as Policy from "@maple/domain/policy"

import { Context, Effect, Layer, Option, Schema, Tracer, Array as Arr, String as Str } from "effect"

import { McpToolExecutor } from "./dispatcher"
import { EdgeCacheService, makeEdgeCacheService, makeMemoryBackend } from "@maple/cache"

import { MCP_ANTICIPATED_ERROR_IDENTIFIERS } from "./expected-failures"
import { mapleToolCatalog, mapleToolCatalogFor, toInputSchema } from "./tools/registry"
import type { McpToolRuntimeRequirements } from "./tools/runtime-services"

import type { TenantContext } from "@maple/domain/http"
import { AuditLogService, makeMemoryAuditLog } from "@maple/backend-core/audit/AuditLogService"
import { CurrentDataScope, effectiveDataScope } from "@maple/backend-core/warehouse/data-scope"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { makeWarehouseServiceStub } from "@maple/backend-core/warehouse/warehouse-test-support"

import { RepoSandboxService } from "@maple/backend-security/sandbox/RepoSandboxService"
import { ExternalDataSourceService } from "@maple/backend-integrations/data-sources/ExternalDataSourceService"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import { OrgProductService } from "@maple/backend-core/org/OrgProductService"
import { type ConnectedSourceRepository, VcsSourceService } from "@maple/backend-vcs/VcsSourceService"

const TENANT: TenantContext = {
	orgId: "org_test" as TenantContext["orgId"],
	userId: "user_test" as TenantContext["userId"],
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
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
	OrgProductService.fixed(),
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

describe("MCP dispatcher", () => {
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

		it("keeps sandbox tools agent-only and PR and investigation probe tools internal", () => {
			const agent = Arr.map(
				Arr.filter(mapleToolCatalog, (d) => d.audience === "agent"),
				(d) => d.name,
			)
			const internal = Arr.map(
				Arr.filter(mapleToolCatalog, (d) => d.audience === "internal"),
				(d) => d.name,
			)
			expect(agent.sort()).toEqual([...AGENT_TOOLS].sort())
			expect(internal.sort()).toEqual([
				"assess_probe",
				"investigate_probe",
				"pr_changed_files",
				"pr_context",
				"pr_file_diff",
			])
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
			{
				const executor = yield* makeValidationExecutor
				const result = yield* executor.execute(TENANT, "inspect_trace", {}, "mcp")
				expect(result.isError).toBe(true)
				expect(result.content[0]?.text).toContain("Invalid parameters")
				expect(result.content[0]?.text).toContain("inspect_trace")
			}

			// On /mcp the visibility gate hides these tools first; this is the registry's own refusal.
			{
				// answers a read-only key's write call as a permission problem, not a bug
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
			}
		}),
	)

	// Before these attributes existed the tool name lived only in a log annotation,
	// so every usage query had to recover it from the per-handler span NAME with
	// `substring(SpanName, 9)`, and the calling surface was not recoverable at all.
	describe("tool-call attribution", () => {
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

it.effect("hands an MCP client the link to a session, and Maple's own chat no link", () =>
	Effect.gen(function* () {
		const warehouse = makeWarehouseServiceStub({
			asExecutor: ({ orgId }) => ({
				orgId,
				query: () => Effect.die("unused"),
				compiledQuery: () => Effect.succeed([]),
				compiledQueryFirst: () => Effect.succeedNone,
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
		const tenant: TenantContext = { ...TENANT, permissions: Policy.grantsOf(["org:admin"]) }
		const textOn = (surface: "mcp" | "chat") =>
			Effect.map(
				executor.execute(tenant, "get_session_transcript", { session_id: "sess_1" }, surface),
				(result) => result.content[0]?.text ?? "",
			)
		expect(yield* textOn("mcp")).toContain("Open in Maple: https://app.maple.test/replays/sess_1")
		expect(yield* textOn("chat")).not.toContain("Open in Maple")
	}),
)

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
			OrgProductService.fixed(),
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
