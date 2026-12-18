/** list_services: a real per-minute rate, next calls aimed at the unhealthy services, and service.namespace. */
import { Schema, Array as Arr, String as Str } from "effect"
import { McpToolOutputs, ListServicesOutput } from "@maple/domain/mcp-outputs"
import { afterAll, assert, beforeAll, describe, it } from "vitest"
import { installFakeWarehouse, restoreWarehouse, type FixtureRule } from "../../__evals__/fake-warehouse"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"
import { renderToolDoc, type ToolDoc } from "../../lib/tool-doc"
import { registerListServicesTool } from "../list-services"
import type { McpToolRegistrar } from "../types"
import { ignoreFamily } from "../types"

let render: ((output: typeof ListServicesOutput.Encoded) => ToolDoc) | undefined
const registrar: McpToolRegistrar = {
	family: ignoreFamily,
	define: (spec) => {
		render = (output) => spec.render(Schema.decodeSync(McpToolOutputs[spec.name])(output))
	},
}
registerListServicesTool(registrar)

const output = {
	// Six hours: 360 minutes.
	timeRange: { start: "2026-09-24 00:00:00", end: "2026-09-24 06:00:00" },
	total: 3,
	services: [
		{ name: "ingest", throughput: 1_440_000, errorRate: 0, p95Ms: 12, namespaces: ["platform"] },
		{ name: "api", throughput: 36_000, errorRate: 0.05, p95Ms: 80, namespaces: ["shop", "shop-canary"] },
		{ name: "tiny-preview", throughput: 3, errorRate: 0, p95Ms: 5 },
	],
}

describe("list_services render", () => {
	it("shows the window total and a per-minute rate", () => {
		const text = renderToolDoc(render!(output))
		assert.notInclude(text, "(rpm)")
		// 1,440,000 entry spans over 360 minutes.
		assert.match(text, /\| ingest \| platform \| 1,440,000 \| 4,000 \|/)
		assert.match(text, /\| tiny-preview \|  \| 3 \| 0\.01 \|/)
	})

	it("shows each service's namespaces, and the namespace a list was limited to", () => {
		const text = renderToolDoc(render!({ ...output, namespace: "shop" }))
		assert.include(text, "| Service | Namespace | Entry spans | Spans/min |")
		assert.match(text, /\| api \| shop, shop-canary \|/)
		assert.include(text, "Namespace: shop")
	})

	it("says namespaces are exact when a namespace matches nothing", () => {
		const text = renderToolDoc(render!({ ...output, total: 0, services: [], namespace: "Shop" }))
		assert.include(text, "call list_services without `namespace`")
	})

	it("points diagnose_service at the erroring service, not the smallest", () => {
		const next = render!(output).next ?? []
		const diagnosed = Arr.map(
			Arr.filter(next, (call) => call.tool === "diagnose_service"),
			(call) => call.args.service,
		)
		assert.deepEqual(diagnosed, ["api"])
		const top = next.find((call) => call.tool === "get_service_top_operations")
		assert.equal(top?.args.service, "ingest")
	})
})

const overviewRow = (
	serviceName: string,
	serviceNamespace: string,
	environment: string,
	throughput: number,
) => ({
	serviceName,
	serviceNamespace,
	environment,
	throughput,
	errorCount: 0,
	estimatedErrorCount: 0,
	spanCount: throughput,
	p50LatencyMs: 10,
	p95LatencyMs: 40,
	p99LatencyMs: 90,
	estimatedSpanCount: throughput,
	firstSeen: "2026-09-24 00:00:00",
	commits: [],
})

// The quiet namespace comes first in row order and in name order, so only throughput puts it second.
const OVERVIEW = [
	overviewRow("ledger", "canary", "staging", 300),
	overviewRow("ledger", "payments", "production", 9_000),
	overviewRow("catalog-search", "shop", "production", 4_000),
	overviewRow("cron-sweeper", "", "production", 12),
	// One namespace's largest row beats the other's, whose two rows together are busier.
	overviewRow("mailer", "batch", "production", 100),
	overviewRow("mailer", "bulk", "staging", 60),
	overviewRow("mailer", "bulk", "dev", 60),
]

/** The services read, honouring its namespace filter as the warehouse would. */
const overviewRule: FixtureRule = {
	match: Str.includes("argMax(cServiceNamespace"),
	rows: (sql) =>
		Str.includes("ServiceNamespace IN ('payments')")(sql)
			? Arr.filter(OVERVIEW, (row) => row.serviceNamespace === "payments")
			: OVERVIEW,
}

describe("list_services namespace", () => {
	let rt: EvalRuntime
	beforeAll(() => {
		installFakeWarehouse([overviewRule], undefined, "empty")
		rt = makeEvalRuntime()
	})
	afterAll(async () => {
		restoreWarehouse()
		await rt.dispose()
	})
	const window = { start_time: "2026-09-24 00:00:00", end_time: "2026-09-24 06:00:00" }
	const services = (result: Awaited<ReturnType<typeof runToolDirect>>) =>
		Schema.decodeSync(ListServicesOutput)(result.structuredContent).services

	it("returns every namespace a service reported, busiest first, and none for a service that sets none", async () => {
		const listed = services(await runToolDirect(rt, "list_services", window))
		assert.deepEqual(
			Arr.map(listed, (service) => [service.name, service.namespaces]),
			[
				["ledger", ["payments", "canary"]],
				["catalog-search", ["shop"]],
				["mailer", ["bulk", "batch"]],
				["cron-sweeper", undefined],
			],
		)
	})

	it("passes the namespace filter to the warehouse read", async () => {
		const result = await runToolDirect(rt, "list_services", { ...window, namespace: "payments" })
		assert.deepEqual(
			Arr.map(services(result), (service) => [service.name, service.throughput, service.namespaces]),
			[["ledger", 9_000, ["payments"]]],
		)
		assert.include(markdown(result), "Namespace: payments")
	})
})
