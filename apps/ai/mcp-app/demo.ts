// Local demo only. Never imported by the MCP resource.
import { show } from "./view"
import { required, button, el, label, main, stamp, type Host, type Output } from "./ui"

const start = Date.UTC(2026, 11, 17, 10, 42, 12)
const time = (offset: number) => new Date(start + offset).toISOString()
const traceId = "07a5eeada15fb9ab7bd8e0705eefd33b"
const timeRange = { start: "2026-12-17 10:00:00", end: "2026-12-17 11:00:00" }
const rows: [number, string, string, number, number, number][] = [
	[0, "gateway", "POST /checkout", 0, 1284, -1],
	[1, "gateway", "Verify session", 8, 41, 0],
	[1, "checkout", "Create order", 62, 1197, 0],
	[2, "checkout", "SELECT cart", 86, 97, 2],
	[2, "inventory", "Reserve stock", 190, 236, 2],
	[3, "inventory", "UPDATE stock", 236, 143, 4],
	[2, "payments", "Authorize payment", 440, 763, 2],
	[3, "payments", "POST /v1/charges", 463, 712, 6],
	[2, "checkout", "Rollback order", 1211, 36, 2],
]
const id = (i: number) => (i < 0 ? "" : (0x71edaa42 + i).toString(16).padStart(16, "0"))
const spans = rows.map(([depth, serviceName, spanName, offset, durationMs, parent], i) => ({
	spanId: id(i),
	parentSpanId: id(parent),
	depth,
	serviceName,
	spanName,
	startTime: time(offset),
	durationMs,
	statusCode: i === 7 ? "Error" : "Ok",
	statusMessage: i === 7 ? "HTTP 504 · Payment provider timed out" : "",
	attributes:
		i === 7 ? { "http.response.status_code": "504", "server.address": "api.payments.example" } : {},
	resourceAttributes: { "deployment.environment": "production", "service.version": "2.18.4" },
})) satisfies Output<"inspect_trace">["spans"]
const logs = [
	[1247, "WARN", "checkout", "Order rolled back after failed authorization", 8],
	[1175, "ERROR", "payments", "Upstream timed out after 712 ms", 7],
	[463, "INFO", "payments", "Sending authorization request", 7],
	[426, "INFO", "inventory", "Reserved 3 items", 4],
	[183, "DEBUG", "checkout", "Loaded cart from primary", 3],
	[49, "INFO", "gateway", "Session verified", 1],
] as const
const logData = {
	timeRange,
	totalCount: logs.length,
	logs: logs.map(([offset, severityText, serviceName, body, i]) => ({
		timestamp: time(offset),
		severityText,
		serviceName,
		body,
		traceId,
		spanId: id(i),
	})),
}
const trace = {
	traceId,
	spans,
	spanCount: spans.length,
	serviceCount: 4,
	rootDurationMs: 1284,
	logs: logData.logs,
	errorsOnly: false,
	omitted: [],
} satisfies Output<"inspect_trace">
const data = Array.from({ length: 60 }, (_, i) => ({
	bucket: stamp(Date.UTC(2026, 11, 17, 10, i)),
	series: {
		gateway: Math.round(
			155 + 24 * Math.sin(i * 1.6) + 35 * Math.sin(i * 0.62) + 1100 * Math.exp(-((i - 42) ** 2) / 3.3),
		),
		inventory: Math.round(62 + 16 * Math.sin(i * 0.85)),
	},
}))
const query = {
	timeRange,
	kind: "timeseries",
	metric: "p95_duration",
	queryContext: { source: "traces", bucketSeconds: 60 },
	unit: "duration_ms",
	result: { kind: "timeseries", data },
} satisfies Output<"query_data">
const edges: [string, string, number, number, number][] = [
	["gateway", "checkout", 4210, 71, 196],
	["mobile", "checkout", 865, 12, 201],
	["checkout", "payments", 5075, 83, 151],
	["checkout", "inventory", 5075, 0, 45],
	["checkout", "orders-db", 10503, 0, 18],
	["payments", "provider", 5075, 83, 143],
]
const map = {
	timeRange,
	serviceCount: 7,
	edges: edges.map(([sourceService, targetService, callCount, errorCount, avgDurationMs]) => ({
		sourceService,
		targetService,
		callCount,
		errorCount,
		avgDurationMs,
		maxDurationMs: avgDurationMs * 6,
	})),
}
const titles = ["Checkout latency", "Payment failures", "Inventory latency", "Requests"]
const dashboard = {
	dashboard: {
		id: "board",
		name: "Checkout health",
		widgets: titles.map((title, i) => ({
			id: String(i),
			display: { title },
			visualization: "chart",
			layout: { x: (i % 2) * 6, y: Math.floor(i / 2) * 4, w: 6, h: 4 },
			dataSource: { kind: "query" },
		})),
	},
}
const host: Host = {
	read: async (name, args) => {
		if (name === "inspect_span")
			return { ...spans.find((s) => s.spanId === args.span_id), traceId, found: true }
		if (name === "inspect_trace") return trace
		if (name === "inspect_chart_data") {
			const i = Number(args.widget_id)
			const samples = data.map(({ bucket, series }, j) => ({
				bucket,
				value: [
					series.gateway,
					j === 42 ? 83 : 0,
					series.inventory,
					Math.round(70 + 16 * Math.sin(j)),
				][i],
			}))
			return {
				widget: { title: titles[i] },
				dashboardName: "Checkout health",
				verdict: "looks_healthy",
				flags: [],
				notes: [],
				queries: [
					{
						queryName: ["p95 (ms)", "Errors", "p95 (ms)", "Requests"][i],
						stats: {
							rowCount: 60,
							firstBucket: required(data[0]).bucket,
							seriesStats: [{ name: titles[i], samples }],
						},
					},
				],
			}
		}
		const matches =
			String(args.start_time) <= stamp(start) &&
			String(args.end_time) > stamp(start) &&
			(args.service === undefined || spans.some((s) => s.serviceName === args.service))
		return {
			timeRange: { start: args.start_time, end: args.end_time },
			traces: matches
				? [
						{
							traceId,
							rootSpanName: required(spans[0]).spanName,
							startTime: time(0),
							hasError: true,
							durationMs: 1284,
							services: [...new Set(spans.map((s) => s.serviceName))],
						},
					]
				: [],
		}
	},
}
const nav = el("nav")
nav.setAttribute("aria-label", "Sample tool results")
required(document.querySelector("header")).append(label("Sample data · 10:42 UTC", "muted"))
for (const [title, content] of Object.entries({
	Trace: trace,
	Latency: query,
	Logs: logData,
	Services: map,
	Dashboard: dashboard,
})) {
	const tab = button(title, () => {
		for (const t of nav.children) t.setAttribute("aria-pressed", String(t === tab))
		show(content, host)
	})
	nav.append(tab)
}
main.before(nav)
required(nav.querySelector("button")).click()
