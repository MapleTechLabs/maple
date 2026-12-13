/**
 * An agent building the mockup flow through the tools, in the order the descriptions teach:
 * validate a draft with mistakes, fix every issue, backtest, save in shadow, read it back,
 * go live, and list runs. Real services on PGlite; the warehouse answers by query context.
 */
import { afterEach, assert, describe, it } from "@effect/vitest"
import { DateTime, Array as Arr, ConfigProvider, Effect, Layer, Schema, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { AlertRuleUpsertRequest } from "@maple/domain/http"
import { encodePublicId, PublicIdPrefixes, V2AlertFlowGraph } from "@maple/domain/http/v2"
import {
	BacktestAlertFlowOutput,
	GetAlertFlowOutput,
	ListAlertFlowRunsOutput,
	UpsertAlertFlowOutput,
	ValidateAlertFlowOutput,
} from "@maple/domain/mcp-outputs"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { Database } from "@maple/backend/platform/DatabaseLive"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertFlowRuns, AlertFlowRunSteps } from "@maple/db/tables"
import { AlertFlowId, AlertFlowRunId } from "@maple/primitives"
import { EdgeCacheServiceLive } from "@maple/backend/platform/CacheBackendLive"
import { Env } from "@maple/backend/platform/Env"
import {
	adminGrants,
	alertServices,
	asOrgId,
	asUserId,
	createErrorRateRule,
	createWebhookDestination,
	DEFAULT_CLOCK_EPOCH_MS,
	makeLayer,
	makeWarehouseStubByContext,
} from "@maple/backend/services/alerts/alerts-service-test-support"
import { CurrentMcpTenant } from "../tenant"
import { renderToolDoc } from "../lib/tool-doc"
import type { McpToolRequirements } from "./runtime-services"
import { ignoreFamily, type McpToolError, type McpToolRegistrar } from "./types"
import {
	registerBacktestAlertFlowTool,
	registerGetAlertFlowRunTool,
	registerGetAlertFlowTool,
	registerListAlertFlowRunsTool,
	registerListAlertFlowsTool,
	registerUpsertAlertFlowTool,
	registerValidateAlertFlowTool,
} from "./alert-flows"
import { unimplementedMcpToolServices } from "../../../test/mcp/unimplemented-tool-services"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const orgId = asOrgId("org_mcp_flows")
const userId = asUserId("user_mcp_flows")
const MIN = 60_000
const NOW = DEFAULT_CLOCK_EPOCH_MS + 10 * 86_400_000
const T0 = NOW - 86_400_000

interface Call {
	readonly output: unknown
	readonly text: string
}
type Invoke = (
	params: Readonly<Record<string, unknown>>,
) => Effect.Effect<Call, McpToolError, McpToolRequirements>

/** Every tool the module defines, called the way the registry would: decode, run, render. */
const tools = (): ReadonlyMap<string, Invoke> => {
	const byName = new Map<string, Invoke>()
	const registrar: McpToolRegistrar = {
		family: ignoreFamily,
		define: (spec) => {
			byName.set(spec.name, (params) =>
				Schema.decodeEffect(spec.parameters)(params).pipe(
					Effect.orDie,
					Effect.flatMap(spec.handler),
					Effect.map((output) => ({ output, text: renderToolDoc(spec.render(output)) })),
				),
			)
		},
	}
	for (const register of [
		registerListAlertFlowsTool,
		registerGetAlertFlowTool,
		registerValidateAlertFlowTool,
		registerBacktestAlertFlowTool,
		registerUpsertAlertFlowTool,
		registerListAlertFlowRunsTool,
		registerGetAlertFlowRunTool,
	])
		register(registrar)
	return byName
}

const call = (name: string, params: Readonly<Record<string, unknown>>) =>
	Effect.suspend(() => {
		const tool = tools().get(name)
		return tool === undefined ? Effect.die(`no tool ${name}`) : tool(params)
	})

const warehouseTime = (ms: number) =>
	Str.replace("Z", "")(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))

const checks = (ruleId: string, startMin: number, statuses: string) =>
	Arr.map(Array.from(statuses), (code, index) => ({
		ruleId,
		groupKey: "checkout",
		timestamp: warehouseTime(T0 + (startMin + index) * MIN),
		status: code === "B" ? "breached" : "healthy",
		level: code === "B" ? "critical" : "",
		observedValue: code === "B" ? 12 : 1,
	}))

interface CheckRows {
	rows: ReadonlyArray<Record<string, unknown>>
}

const layerFor = (testDb: TestDb, holder: CheckRows) =>
	Layer.mergeAll(
		unimplementedMcpToolServices,
		makeLayer(
			testDb,
			makeWarehouseStubByContext({
				get alertFlowBacktestChecks() {
					return holder.rows
				},
			}),
		),
		Layer.succeed(CurrentMcpTenant, {
			orgId,
			userId,
			roles: [],
			permissions: adminGrants,
			authMode: "self_hosted",
		}),
	).pipe(
		Layer.provideMerge(Layer.mergeAll(testDb.layer, EdgeCacheServiceLive)),
		Layer.provideMerge(Env.layer),
		Layer.provide(
			ConfigProvider.layer(
				ConfigProvider.fromUnknown({
					TINYBIRD_HOST: "https://api.tinybird.co",
					TINYBIRD_TOKEN: "test-token",
					MAPLE_AUTH_MODE: "self_hosted",
					MAPLE_ROOT_PASSWORD: "test-root-password",
					MAPLE_DEFAULT_ORG_ID: "default",
					MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
					MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
					INTERNAL_SERVICE_TOKEN: "test-internal-token",
				}),
			),
		),
	)

/** The mockup flow with REST ids, as an agent would write it, plus whatever `mistakes` add. */
const mockupGraph = (ids: { errors: string; latency: string; destination: string }, mistakes = false) => ({
	nodes: [
		{ id: "errors", kind: "signal", rule_id: ids.errors },
		{ id: "latency", kind: "signal", rule_id: ids.latency },
		{ id: "both", kind: "correlate", mode: "all", within_minutes: 10, match_groups_on: [] },
		{
			id: "no_deploy",
			kind: "gate",
			conditions: [{ type: "deploy", service_name: "checkout", within_minutes: 15 }],
		},
		{ id: "confirm", kind: "wait", minutes: 3, recheck: true },
		{
			id: "inv",
			kind: "investigate",
			timeout_minutes: 5,
			classify: { question: "Where is the fault?", choices: ["upstream_provider", "our_code"] },
		},
		{
			id: "route",
			kind: "branch",
			paths: [
				{
					id: "upstream",
					when: [{ field: "diagnosis.classification", op: "eq", value: "upstream_provider" }],
				},
			],
		},
		{ id: "tell_payments", kind: "notify", destination_ids: [ids.destination], severity: "warning" },
		{ id: "page", kind: "notify", destination_ids: [ids.destination], severity: "critical" },
		{ id: "unacked", kind: "incident_event", event: { type: "unacknowledged", after_minutes: 15 } },
		{ id: "page_leads", kind: "notify", destination_ids: [ids.destination], severity: "critical" },
		...(mistakes ? [{ id: "orphan", kind: "wait", minutes: 5, recheck: false }] : []),
	],
	edges: [
		{ from: "errors", to: "both" },
		{ from: "latency", to: "both" },
		{ from: "both.met", to: "no_deploy" },
		{ from: "no_deploy.pass", to: "confirm" },
		// The mistake: a wait with recheck has `holds`/`recovered`, not `done`.
		{ from: mistakes ? "confirm.done" : "confirm.holds", to: "inv" },
		{ from: "inv.diagnosis", to: "route" },
		{ from: "inv.timeout", to: "page" },
		{ from: "route.upstream", to: "tell_payments" },
		{ from: "route.otherwise", to: "page" },
		{ from: "unacked", to: "page_leads" },
	],
})

const asValidation = Schema.decodeUnknownSync(ValidateAlertFlowOutput)
const asBacktest = Schema.decodeUnknownSync(BacktestAlertFlowOutput)
const asUpsert = Schema.decodeUnknownSync(UpsertAlertFlowOutput)
const asFlow = Schema.decodeUnknownSync(GetAlertFlowOutput)
const asRuns = Schema.decodeUnknownSync(ListAlertFlowRunsOutput)
const encodeGraph = Schema.encodeSync(V2AlertFlowGraph)

describe("alert flow MCP tools, driven like an agent", () => {
	it.effect("validate, fix, backtest, save in shadow, read back, go live, list runs", () => {
		const testDb = createTestDb(trackedDbs)
		const holder: CheckRows = { rows: [] }
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			const alerts = yield* alertServices
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const errors = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			const latency = yield* createErrorRateRule(
				alerts,
				orgId,
				userId,
				destination.id,
				"Payments latency",
			)
			const ids = {
				errors: encodePublicId(PublicIdPrefixes.alertRule, errors.id),
				latency: encodePublicId(PublicIdPrefixes.alertRule, latency.id),
				destination: encodePublicId(PublicIdPrefixes.alertDestination, destination.id),
			}
			holder.rows = [
				...checks(errors.id, 0, `${Str.repeat(20)("B")}HHH`),
				...checks(latency.id, 2, Str.repeat(28)("B")),
			]

			// 1. A draft with two mistakes: both come back, each naming its node.
			const draft = yield* call("validate_alert_flow", { graph: mockupGraph(ids, true) })
			const drafted = asValidation(draft.output)
			assert.isFalse(drafted.valid)
			assert.deepStrictEqual(
				Arr.map(drafted.issues, (i) => [i.code, i.node_id]),
				[
					["unknown_port", "confirm"],
					["unreachable", "inv"],
					["unreachable", "route"],
					["unreachable", "tell_payments"],
					["unreachable", "page"],
					["unreachable", "orphan"],
					// The cut path also leaves the lifecycle node with no incident to listen to.
					["incident_event_without_incident", "unacked"],
				],
			)
			assert.include(
				draft.text,
				'confirm: "confirm" has no "done" output; it has "holds", "recovered".',
			)
			assert.include(draft.text, "orphan:")
			assert.include(draft.text, "validate_alert_flow")

			// 2. Fixed: valid, with the sentence summary.
			const fixed = yield* call("validate_alert_flow", { graph: mockupGraph(ids) })
			assert.isTrue(asValidation(fixed.output).valid)
			assert.include(fixed.text, "errors: Checkout error rate breaches")
			assert.include(fixed.text, "backtest_alert_flow")

			// 3. Backtest the draft: two rule incidents become one correlated page.
			const backtest = yield* call("backtest_alert_flow", { graph: mockupGraph(ids), days: 7 })
			assert.deepInclude(asBacktest(backtest.output), {
				days: 7,
				runs: 1,
				incidentsOpened: 1,
				ruleIncidents: 2,
			})
			assert.include(backtest.text, "Incidents the flow opens")
			assert.include(backtest.text, "route.otherwise")
			assert.include(backtest.text, "Branch paths reading diagnosis fields never matched")

			// 4. A save with a mistake is refused with every issue listed.
			const refused = yield* Effect.flip(
				call("upsert_alert_flow", { name: "Checkout outage", graph: mockupGraph(ids, true) }),
			)
			assert.strictEqual(refused._tag, "@maple/mcp/errors/McpInvalidInputError")
			assert.include(refused.message, "- confirm:")
			assert.include(refused.message, "- orphan:")

			// 5. Saved in shadow; the stored graph is the one sent, the summary reads back.
			const saved = yield* call("upsert_alert_flow", {
				name: "Checkout outage",
				graph: JSON.stringify(mockupGraph(ids)),
				mode: "shadow",
			})
			const flow = asUpsert(saved.output).flow
			assert.strictEqual(flow.mode, "shadow")
			assert.include(saved.text, "## Alert Flow Created")
			assert.include(saved.text, "    [met] no_deploy: unless checkout deployed in the last 15m")
			assert.include(saved.text, 'mode="live"')

			const read = yield* call("get_alert_flow", { flow_id: flow.publicId })
			assert.deepStrictEqual<unknown>(encodeGraph(asFlow(read.output).flow.graph), mockupGraph(ids))
			assert.include(read.text, "[otherwise] page: notify Primary webhook at critical")
			assert.include(read.text, '"rule_id": "alrt_')

			// 6. Live, then the runs list (empty until a rule breaches).
			const live = yield* call("upsert_alert_flow", { flow_id: flow.publicId, mode: "live" })
			assert.deepInclude(asUpsert(live.output).flow, { mode: "live", version: 1 })
			assert.include(live.text, "## Alert Flow Updated")
			const listed = yield* call("list_alert_flows", {})
			assert.include(listed.text, "Checkout outage")
			const runs = yield* call("list_alert_flow_runs", { flow_id: flow.publicId })
			assert.strictEqual(asRuns(runs.output).total, 0)
			assert.include(runs.text, "No runs yet")
			// A page past the end says so, not that the flow never ran.
			const past = yield* call("list_alert_flow_runs", { flow_id: flow.publicId, offset: 20 })
			assert.include(past.text, "No runs at offset 20")
			assert.notInclude(past.text, "No runs yet")
		}).pipe(Effect.provide(layerFor(testDb, holder)))
	})

	it.effect("upgrades an existing rule into a flow: its signal wired to its destinations", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			const created = yield* call("upsert_alert_flow", {
				from_rule_id: encodePublicId(PublicIdPrefixes.alertRule, rule.id),
			})
			const upgraded = asUpsert(created.output)
			assert.deepInclude(upgraded, { created: true, fromRuleId: rule.id })
			assert.deepInclude(upgraded.flow, { name: "Checkout error rate", mode: "shadow" })
			assert.include(
				created.text,
				"signal: Checkout error rate breaches\n  notify: notify Primary webhook at critical",
			)
			const both = yield* Effect.flip(
				call("upsert_alert_flow", { from_rule_id: rule.id, flow_id: upgraded.flow.id }),
			)
			assert.strictEqual(both._tag, "@maple/mcp/errors/McpInvalidInputError")

			// A run of it, read back the way an agent asks why it went where it did.
			const database = yield* Database
			const runId = Schema.decodeSync(AlertFlowRunId)("0199b000-0000-7000-8000-000000000009")
			yield* database.execute((db) =>
				Effect.andThen(
					db.run(
						PG.insertInto(AlertFlowRuns).values({
							id: runId,
							orgId,
							flowId: Schema.decodeSync(AlertFlowId)(upgraded.flow.id),
							version: 1,
							mode: "live",
							groupKey: "__total__",
							triggerRuleId: rule.id,
							triggerNodeId: "signal",
							status: "completed",
							tokensJson: { tokens: [], visited: ["signal", "notify"] },
							contextJson: {
								trigger: {
									signalNodeId: "signal",
									value: 12.5,
									severity: "critical",
									groupKey: "__total__",
									labels: {},
								},
							},
							incidentId: null,
							investigationId: null,
							nextWakeAt: null,
							claimedAt: null,
							attempt: 1,
							acted: true,
							startedAt: 0,
							endedAt: 60_000,
							updatedAt: 60_000,
						}),
					),
					db.run(
						PG.insertInto(AlertFlowRunSteps).values({
							orgId,
							runId,
							nodeId: "notify",
							port: "out",
							outcome: "sent",
							detail: "notify: 1 queued",
							outputJson: null,
							startedAt: 0,
							endedAt: 60_000,
						}),
					),
				),
			)
			const read = yield* call("get_alert_flow_run", { run_id: runId })
			assert.include(read.text, "notify: 1 queued")
			assert.include(read.text, '"value": 12.5')
			const listedRuns = yield* call("list_alert_flow_runs", { flow_id: upgraded.flow.publicId })
			assert.include(listedRuns.text, encodePublicId(PublicIdPrefixes.alertRule, rule.id))
			assert.include(listedRuns.text, "notify.out")
		}).pipe(Effect.provide(layerFor(testDb, { rows: [] })))
	})

	it.effect("refuses to convert a two-tier rule, pointing at a severity branch", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				new AlertRuleUpsertRequest({
					name: "Checkout error rate, tiered",
					enabled: true,
					serviceNames: ["checkout"],
					signalType: "error_rate",
					comparator: "gt",
					windowMinutes: 5,
					thresholds: [
						{
							severity: "warning",
							value: 5,
							upper: null,
							recoveryValue: null,
							destinationIds: [destination.id],
						},
						{
							severity: "critical",
							value: 15,
							upper: null,
							recoveryValue: null,
							destinationIds: [destination.id],
						},
					],
				}),
			)
			const refused = yield* Effect.flip(call("upsert_alert_flow", { from_rule_id: rule.id }))
			assert.strictEqual(refused._tag, "@maple/mcp/errors/McpInvalidInputError")
			assert.include(refused.message, "branch on trigger.severity")
		}).pipe(Effect.provide(layerFor(testDb, { rows: [] })))
	})
})
