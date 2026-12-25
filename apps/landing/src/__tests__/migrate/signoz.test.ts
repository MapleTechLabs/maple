import { Array as Arr } from "effect"
import { expect, it, vi } from "vitest"
import {
	API_KEY,
	CLICKHOUSE_PASSWORD,
	logRow,
	makeFakeSignoz,
	nanosAgo,
	type Series,
	spanRow,
} from "./fake-signoz"
import { CODE, KEY, makeFakeMaple } from "./fake-maple"
import { dropped, repository, serve, shipped } from "./kit"

// Every test starts several processes.
vi.setConfig({ testTimeout: 60_000 })

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const midnight = (days: number) => Number(nanosAgo(days, 0) / 1_000_000n)
const dayOf = (days: number) => new Date(midnight(days)).toISOString().slice(0, 10)

const setUp = async (
	signoz: ReturnType<typeof makeFakeSignoz>,
	maple: ReturnType<typeof makeFakeMaple>,
	options: { readonly runtime?: string; readonly clickhouse?: string } = {},
) => {
	const repo = repository([shipped("signoz.mjs")], options.runtime)
	const env = {
		SIGNOZ_API_KEY: API_KEY,
		SIGNOZ_URL: await serve(signoz.handler),
		...(options.clickhouse ? { SIGNOZ_CLICKHOUSE_URL: options.clickhouse } : undefined),
	}
	const connected = await repo.run(["connect", CODE, "--api", await serve(maple.handler)])
	expect(connected).toMatchObject({ code: 0 })
	const run = async (...args: ReadonlyArray<string>) => {
		const ran = await repo.run([...args, "--adapter", "signoz.mjs"], env)
		for (const secret of [API_KEY, KEY, CLICKHOUSE_PASSWORD, encodeURIComponent(CLICKHOUSE_PASSWORD)]) {
			expect(ran.output).not.toContain(secret)
		}
		return ran
	}
	return { repo, run }
}

/** A point every hour, from one hour before that day until it ends. */
const hourly = (days: number, value: (hour: number) => number) =>
	Arr.makeBy(25, (index) => ({ at: midnight(days) + (index - 1) * HOUR_MS + 1, value: value(index) }))

const exception = JSON.stringify({
	name: "exception",
	timeUnixNano: 1,
	attributeMap: {
		"exception.type": "TypeError",
		"exception.message": "id is undefined",
		"exception.stacktrace": "TypeError: id is undefined\n    at createOrder (/app/orders.js:42:18)",
	},
	isError: true,
})
const retried = JSON.stringify({ name: "retry", timeUnixNano: 2 })

it.each(["node", "bun"])("moves an organization's past with %s", async (runtime) => {
	const maple = makeFakeMaple({ days: 3, services: ["checkout-api"] })
	const at = nanosAgo(1) + 123_456_789n
	const series: ReadonlyArray<Series> = [
		{
			metric: "http.server.duration.bucket",
			temporality: "Cumulative",
			grows: true,
			labels: { le: "0.5" },
			// Starts again at zero in hour 10.
			points: hourly(1, (hour) => (hour < 10 ? hour * 2.0625 : (hour - 9) * 3)),
		},
		// Nothing before the day: its first point has no difference.
		{
			metric: "orders",
			temporality: "Cumulative",
			grows: true,
			points: hourly(1, (hour) => hour).slice(5),
		},
		{ metric: "jobs", temporality: "Delta", grows: true, points: hourly(1, () => 7) },
		{ metric: "queue.size", temporality: "Cumulative", grows: false, points: hourly(1, () => 0.123456) },
		{ metric: "queue.change", temporality: "Delta", grows: false, points: hourly(1, () => -2) },
		{
			metric: "signoz_calls_total",
			temporality: "Cumulative",
			grows: true,
			points: hourly(1, (hour) => hour),
		},
	]
	const signoz = makeFakeSignoz({
		logs: [
			logRow(at, 1),
			logRow(at + 1n, 2, {
				severity_number: 0,
				severity_text: "Warning",
				text: "",
				document: '{"message":"plain"}',
			}),
			logRow(at + 2n, 3, {
				trace_id: "",
				span_id: "",
				text: "",
				document: '{"message":null,"order":{"id":7}}',
				resources: JSON.stringify({ "deployment.environment": "e".repeat(501) }),
			}),
			logRow(at + 3n, 5, { text: "", document: '{"message":0}' }),
			logRow(nanosAgo(2, 0), 4),
		],
		spans: [
			spanRow(at, 1, {
				status_code: 2,
				status_message: "failed",
				happened: JSON.stringify([exception, retried]),
				links: JSON.stringify([
					{ refType: "CHILD_OF" },
					{ traceId: "c1", spanId: "d1", refType: "FOLLOWS_FROM" },
				]),
			}),
			spanRow(at + 5n, 2, { parent_span_id: "bbbbbbbbbbbbbbb1", kind: 3, status_code: 1 }),
		],
		series,
	})
	const { repo, run } = await setUp(signoz, maple, { runtime })

	expect(await run("check")).toEqual({ code: 0, output: "access: ok for SigNoz\n" })

	const listed = await run("inventory")
	expect(listed, listed.output).toMatchObject({ code: 0 })
	expect(listed.output).toContain("could not list v2/metric_reduction_rules: SigNoz answered 451")
	expect(maple.tools.get("signoz")).toMatchObject({
		state: "read",
		adapter: "ready",
		signals: [
			{ signal: "logs", days: 3, records: 5 },
			{ signal: "traces", records: 2 },
			{ signal: "metrics", records: 120 },
		],
	})
	const items = Arr.map([...maple.items.values()], (item) => [item.kind, item.source_id, item.state])
	expect(items).toHaveLength(205 + 7)
	expect(items).toEqual(
		expect.arrayContaining([
			["dashboard", "d1", "found"],
			["dashboard", "more-202", "found"],
			["alert", "r1", "found"],
			["other", "channel:c1", "found"],
			["other", "maintenance:m1", "found"],
			["other", "pipeline:p1", "found"],
			["other", "funnel:f1", "found"],
			["other", "view:v1", "cannot_move"],
			["other", "span-metrics", "skipped"],
		]),
	)
	expect(maple.items.get("signoz dashboard d2")).toMatchObject({
		state: "cannot_move",
		reason: expect.stringContaining("old format"),
	})
	expect(repo.read(".maple-migration/signoz/dashboard-d1.json")).toContain("Latency")
	expect(repo.read(".maple-migration/signoz/alert-r1.json")).toContain("compositeQuery")

	const sampled = await run("sample")
	expect(sampled, sampled.output).toMatchObject({ code: 0 })
	expect(sampled.output).toContain("signoz metrics")
	expect(maple.files.size).toBe(0)

	const uploaded = await run("upload")
	expect(uploaded, uploaded.output).toMatchObject({ code: 0 })
	expect(uploaded.output).not.toContain("DIFFERS")
	expect(uploaded.output).toContain(`signoz logs ${dayOf(1)} sent records=4 parts=1 tool_count=4\n`)
	expect(uploaded.output).toContain(`signoz logs ${dayOf(3)} sent records=0 parts=0 tool_count=0\n`)

	const time = `${dayOf(1)}T12:00:00.12345678`
	expect(maple.recordsOf("signoz", "logs", dayOf(1))).toEqual([
		{
			type: "log",
			time: `${time}9Z`,
			service: "checkout-api",
			environment: "production",
			severity: "info",
			body: "order 1 accepted",
			trace_id: "da6caabcd90e45fdb81f6655824a5f88",
			span_id: "83db1ad17e67dfe7",
			attributes: {
				"http.route": "/orders",
				"http.response.status_code": 200,
				ratio: 0.123456,
				cached: true,
				"otel.scope.name": "orders",
			},
			resource: {
				"service.name": "checkout-api",
				"deployment.environment": "production",
				"host.name": "web-1",
			},
			source_id: "2fXy00000000000000000000001",
		},
		expect.objectContaining({ severity: "warn", body: "plain" }),
		expect.objectContaining({
			service: "unknown_service",
			environment: "e".repeat(500),
			body: '{"order":{"id":7}}',
		}),
		expect.objectContaining({ body: '{"message":0}' }),
	])
	expect(maple.recordsOf("signoz", "traces")).toMatchObject([
		{
			time: `${time}9Z`,
			name: "POST /orders",
			kind: "server",
			duration_ms: 1.234567,
			status: "error",
			status_message: "failed",
			exception: {
				type: "TypeError",
				message: "id is undefined",
				stack: expect.stringContaining("createOrder"),
			},
			attributes: {
				"signoz.events": [retried],
				"signoz.links": ['{"traceId":"c1","spanId":"d1","refType":"FOLLOWS_FROM"}'],
				"otel.scope.name": "orders-http",
				"otel.scope.version": "1.2.0",
			},
		},
		{ kind: "client", status: "ok", parent_span_id: "bbbbbbbbbbbbbbb1" },
	])
	expect(maple.recordsOf("signoz", "traces")[1]).not.toHaveProperty("exception")

	const pointsOf = (name: string) =>
		Arr.filter(maple.recordsOf("signoz", "metrics", dayOf(1)), (record) => record.name === name)
	const buckets = pointsOf("http.server.duration.bucket")
	expect(buckets[0]).toMatchObject({
		kind: "counter",
		unit: "ms",
		value: 2.0625,
		service: "checkout-api",
		attributes: { le: "0.5", "otel.scope.name": "orders" },
	})
	expect(buckets[0]?.attributes).not.toHaveProperty("__temporality__")
	expect(Arr.map(buckets, (point) => point.value)).toEqual([
		...Arr.replicate(2.0625, 9),
		...Arr.replicate(3, 15),
	])
	expect(pointsOf("orders")).toHaveLength(19)
	expect(pointsOf("jobs")[0]).toMatchObject({ kind: "counter", value: 7 })
	expect(pointsOf("queue.size")[0]).toMatchObject({ kind: "gauge", value: 0.123456 })
	expect(pointsOf("queue.change")[0]).toMatchObject({ kind: "gauge", value: -2 })
	expect(pointsOf("signoz_calls_total")).toEqual([])
})

it("compares a total that was quiet over midnight with its last point", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["checkout-api"] })
	const pointsAt = (points: ReadonlyArray<readonly [hour: number, value: number]>) =>
		Arr.map(points, ([hour, value]) => ({ at: midnight(1) + hour * HOUR_MS, value }))
	const total = { metric: "orders", temporality: "Cumulative", grows: true } as const
	const signoz = makeFakeSignoz({
		series: [
			{
				...total,
				points: pointsAt([
					[-2, 100],
					[0, 110],
					[0.5, 115],
				]),
			},
			// New on this day.
			{
				...total,
				metric: "refunds",
				points: pointsAt([
					[1, 40],
					[2, 43],
				]),
			},
		],
	})
	const { run } = await setUp(signoz, maple)
	await run("inventory")
	const uploaded = await run("upload", "--day", dayOf(1))
	expect(uploaded.output).toContain(`signoz metrics ${dayOf(1)} sent records=3 parts=1 tool_count=3\n`)
	expect(Arr.map(maple.recordsOf("signoz", "metrics"), (record) => [record.name, record.value])).toEqual([
		["orders", 10],
		["orders", 5],
		["refunds", 3],
	])
})

it.each(["query API", "ClickHouse"])(
	"reads equal times over page borders once through the %s",
	async (route) => {
		const maple = makeFakeMaple({ days: 1, services: ["checkout-api"] })
		const start = nanosAgo(1, 0)
		const noon = nanosAgo(1)
		// More than any page at one nanosecond, a full page next to it, both ends of the day, and its neighbours.
		const signoz = makeFakeSignoz({
			logs: [
				...Arr.makeBy(21_000, (index) => logRow(noon, index)),
				...Arr.makeBy(5000, (index) => logRow(noon + 1n, 30_000 + index)),
				...Arr.makeBy(6000, (index) =>
					logRow(noon + BigInt(index) * 1_000_000_000n + 2n, 40_000 + index),
				),
				logRow(start, 50_000),
				logRow(start + BigInt(DAY_MS) * 1_000_000n - 1n, 50_001),
				logRow(start - 1n, 50_002),
				logRow(start + BigInt(DAY_MS) * 1_000_000n, 50_003),
			],
		})
		const clickhouse = new URL(await serve(signoz.clickhouse))
		clickhouse.username = "reader"
		clickhouse.password = encodeURIComponent(CLICKHOUSE_PASSWORD)
		const { run } = await setUp(
			signoz,
			maple,
			route === "ClickHouse" ? { clickhouse: clickhouse.href } : {},
		)
		expect(await run("check")).toMatchObject({ code: 0 })
		expect(await run("inventory")).toMatchObject({ code: 0 })
		const uploaded = await run("upload", "--signal", "logs", "--day", dayOf(1))
		expect(uploaded, uploaded.output).toMatchObject({ code: 0 })
		expect(uploaded.output).toContain("records=32002 parts=1 tool_count=32002\n")
		const ids = Arr.map(maple.recordsOf("signoz", "logs"), (record) => record.source_id)
		expect(new Set(ids).size).toBe(32_002)
		expect(signoz.calls.some((call) => call.path === "/api/v5/query_range")).toBe(route === "query API")
	},
)

it("waits when told to and gets through an outage", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["checkout-api"] })
	const answers: Array<() => Response> = []
	const signoz = makeFakeSignoz({
		logs: Arr.makeBy(9000, (index) => logRow(nanosAgo(1) + BigInt(index) * 1_000_000n, index)),
		before: ({ body }) => (body.includes("ORDER BY timestamp") ? answers.pop()?.() : undefined),
	})
	const { run } = await setUp(signoz, maple)
	expect(await run("inventory")).toMatchObject({ code: 0 })
	answers.push(
		() => new Response("too many requests", { status: 429, headers: { "retry-after": "1" } }),
		() => new Response("bad gateway", { status: 502 }),
		dropped,
	)
	expect(await run("upload", "--signal", "logs")).toMatchObject({ code: 0 })
	expect(answers).toEqual([])
	expect(maple.recordsOf("signoz", "logs")).toHaveLength(9000)
})

it.each([
	["expired", "does not accept SIGNOZ_API_KEY. It is wrong or has expired"],
	[
		"no-sql",
		"The key may not read logs, traces and metrics with ClickHouse SQL. Give its service account the role",
	],
	["no-dashboards", "The key may not read dashboards. Give its service account the role signoz-viewer"],
] as const)("asks for access with a key that is %s", async (access, problem) => {
	const maple = makeFakeMaple({ days: 1, services: [] })
	const { run } = await setUp(makeFakeSignoz({ access }), maple)
	const checked = await run("check")
	expect(checked.code).toBe(4)
	expect(checked.output).toContain(problem)
	expect(maple.tools.get("signoz")).toMatchObject({
		state: "needs_access",
		access_url: expect.stringContaining("signoz.io/docs"),
	})
})

it("takes a server without a list of downtimes", async () => {
	const before = ({ path }: { readonly path: string }) =>
		path.endsWith("/downtime_schedules") ? new Response("not found", { status: 404 }) : undefined
	const { run } = await setUp(makeFakeSignoz({ before }), makeFakeMaple({ days: 1, services: [] }))
	expect(await run("check")).toEqual({ code: 0, output: "access: ok for SigNoz\n" })
})

it("names an address that is not SigNoz", async () => {
	const before = () => new Response("<!doctype html><title>Shop</title>")
	const { run } = await setUp(makeFakeSignoz({ before }), makeFakeMaple({ days: 1, services: [] }))
	const checked = await run("check")
	expect(checked.code).toBe(4)
	expect(checked.output).toContain("There is no list of dashboards at SIGNOZ_URL http")
})

it("sends a password with a bare percent sign as it is", async () => {
	const passwords: Array<string | null> = []
	const address = await serve(async (request) => {
		passwords.push(request.headers.get("x-clickhouse-key"))
		return new Response("no", { status: 403 })
	})
	const clickhouse = address.replace("://", "://reader:100%secret@")
	const { run } = await setUp(makeFakeSignoz({}), makeFakeMaple({ days: 1, services: [] }), { clickhouse })
	const checked = await run("check")
	expect(checked.code, checked.output).toBe(4)
	expect(checked.output).not.toContain("100%secret")
	expect(new Set(passwords)).toEqual(new Set(["100%secret"]))
})

it("names a wrong ClickHouse user", async () => {
	const signoz = makeFakeSignoz({})
	const clickhouse = (await serve(signoz.clickhouse)).replace("://", "://reader:wrong@")
	const { run } = await setUp(signoz, makeFakeMaple({ days: 1, services: [] }), { clickhouse })
	const checked = await run("check")
	expect(checked.code).toBe(4)
	expect(checked.output).toContain("can't read signoz_logs.distributed_logs_v2")
	expect(checked.output).not.toContain("wrong@")
})

it("lists what the Community edition has, and asks once for what it does not", async () => {
	const maple = makeFakeMaple({ days: 1, services: [] })
	const signoz = makeFakeSignoz({ edition: "community" })
	const { run } = await setUp(signoz, maple)
	const listed = await run("inventory")
	expect(listed, listed.output).toMatchObject({ code: 0 })
	expect(listed.output).not.toContain("could not list")
	expect(maple.items.get("signoz other pipeline:p1")).toMatchObject({ name: "nginx" })
	for (const path of ["/api/v2/log_pipelines", "/api/v2/metric_reduction_rules"]) {
		expect(Arr.filter(signoz.calls, (call) => call.path === path)).toHaveLength(1)
	}
})

it.each([
	["v1", expect.not.objectContaining({ "otel.scope.name": expect.anything() })],
	["v2", expect.objectContaining({ "otel.scope.name": "orders-http" })],
] as const)("reads a span that ends before it starts, in %s", async (version, attributes) => {
	const maple = makeFakeMaple({ days: 1, services: ["checkout-api"] })
	// SigNoz keeps the difference as an unsigned number: this is -1 ms.
	const spans = [spanRow(nanosAgo(1), 1, { duration: "18446744073708551616" })]
	const { run } = await setUp(makeFakeSignoz({ version, spans }), maple)
	expect(await run("inventory")).toMatchObject({ code: 0 })
	const uploaded = await run("upload", "--signal", "traces")
	expect(uploaded, uploaded.output).toMatchObject({ code: 0 })
	expect(maple.recordsOf("signoz", "traces")).toMatchObject([{ duration_ms: 0, attributes }])
})

it("lists what an older version has", async () => {
	const maple = makeFakeMaple({ days: 1, services: [] })
	const { repo, run } = await setUp(makeFakeSignoz({ version: "v1" }), maple)
	expect(await run("check")).toMatchObject({ code: 0 })
	const listed = await run("inventory")
	expect(listed, listed.output).toMatchObject({ code: 0 })
	expect(Arr.map([...maple.items.values()], (item) => [item.source_id, item.name])).toEqual([
		["d1", "Checkout"],
		["r1", "Many errors"],
		["channel:c1", "Team Slack"],
		["maintenance:m1", "Sunday deploys"],
		["funnel:f1", "Cart to order"],
	])
	expect(repo.read(".maple-migration/signoz/other-channel_c1.json")).not.toContain("api_url")
	expect(maple.tools.get("signoz")?.signals).toMatchObject([{ records: 0 }, { records: 0 }, { records: 0 }])
})
