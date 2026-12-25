import { Array as Arr } from "effect"
import { expect, it, vi } from "vitest"
import { API_KEY, APP_KEY, type FakeMetric, log, makeFakeDatadog, SCOPES, span, TOKEN } from "./fake-datadog"
import { CODE, KEY, makeFakeMaple } from "./fake-maple"
import { daysSince, dropped, repository, serve, shipped } from "./kit"

// Every test starts several processes.
vi.setConfig({ testTimeout: 60_000 })

const DAY_MS = 86_400_000
const daysAgo = (days: number, hour = 12) => {
	const at = new Date(Date.now() - days * DAY_MS)
	at.setUTCHours(hour, 0, 0, 0)
	return at
}
const after = (at: Date, ms: number) => new Date(at.getTime() + ms)
const dayOf = (at: Date) => at.toISOString().slice(0, 10)

const setUp = async (
	datadog: ReturnType<typeof makeFakeDatadog>,
	maple: ReturnType<typeof makeFakeMaple>,
	access: Readonly<Record<string, string>> = { DD_APP_KEY: TOKEN },
	runtime?: string,
) => {
	const repo = repository([shipped("datadog.mjs")], runtime)
	const env = { DD_SITE: await serve(datadog.handler), ...access }
	const connected = await repo.run(["connect", CODE, "--api", await serve(maple.handler)])
	expect(connected).toMatchObject({ code: 0 })
	const run = async (...args: ReadonlyArray<string>) => {
		const ran = await repo.run([...args, "--adapter", "datadog.mjs"], env)
		for (const secret of [TOKEN, APP_KEY, API_KEY, KEY]) expect(ran.output).not.toContain(secret)
		return ran
	}
	return { repo, run }
}

const METRICS = {
	"orders.created": {
		type: "rate",
		since: daysAgo(5, 0),
		series: [
			{ tags: ["service:checkout-api", "env:production", "plan:pro", "aws_region:eu"], value: 3 },
			{ tags: ["service:checkout-api", "env:production", "plan:free", "aws_region:eu"], value: 7 },
		],
	},
	"queue.size": { type: "gauge", since: daysAgo(5, 0), series: [{ tags: ["host:i-0123"], value: 12 }] },
	"checkout.time": {
		type: "distribution",
		unit: "second",
		since: daysAgo(5, 0),
		series: [{ tags: ["service:checkout-api", "env:production"], value: 0.25 }],
	},
} satisfies Readonly<Record<string, FakeMetric>>

it.each(["node", "bun"])("moves an organization's past with %s", async (runtime) => {
	const maple = makeFakeMaple({ days: 3, services: ["checkout-api"] })
	const datadog = makeFakeDatadog({
		logs: [
			...Arr.makeBy(130, (index) => log(after(daysAgo(1), index), index)),
			...Arr.makeBy(20, (index) =>
				log(after(daysAgo(2, 0), index + 1), index, {
					service: undefined,
					status: "ok",
					message: undefined,
					attributes: { trace_id: "da6caabcd90e45fdb81f6655824a5f88", span_id: "83db1ad17e67dfe7" },
				}),
			),
		],
		spans: [
			...Arr.makeBy(9, (index) => span(after(daysAgo(1), index), index)),
			span(after(daysAgo(1), 9), 9, { trace_id: "1".repeat(32) }),
			span(after(daysAgo(1), 50), 50, {
				trace_id: "290112412912323456789012345678901234567",
				parent_id: "12174885344805365765",
				status: "error",
				custom: { error: { type: "ValueError", message: "no stock", stack: "Traceback" } },
			}),
		],
		metrics: METRICS,
		issues: [
			{ id: "c1726a66", state: "ACKNOWLEDGED", errors: [daysAgo(40), daysAgo(3), daysAgo(2)] },
			{ id: "d1726a66", state: "EXCLUDED", errors: [daysAgo(3)] },
		],
	})
	const { repo, run } = await setUp(datadog, maple, undefined, runtime)

	expect(await run("check")).toEqual({ code: 0, output: "access: ok for Datadog\n" })

	const listed = await run("inventory")
	expect(listed, listed.output).toMatchObject({ code: 0 })
	expect(listed.output).toContain("logs: 150 records are 1 requests, Datadog allows 10000 in 1 seconds")
	expect(maple.tools.get("datadog")).toMatchObject({
		state: "read",
		adapter: "ready",
		signals: [
			{ signal: "logs", days: 3, records: 150 },
			{ signal: "traces", days: daysSince(daysAgo(1)), records: 11 },
			// 7 series with 144 points a day over 6 days.
			{ signal: "metrics", days: 6, records: 7 * 144 * 6 - 144 * 6 },
			{ signal: "issues", records: 2 },
		],
	})
	expect(Arr.map([...maple.items.values()], (item) => [item.kind, item.source_id, item.state])).toEqual([
		["dashboard", "5vp-fxm-s4j", "found"],
		["alert", "101", "found"],
		["alert", "102", "found"],
		["alert", "103", "skipped"],
		["alert", "104", "cannot_move"],
		["slo", "70e82706f4ae56ff8bdd7f02e767f97c", "found"],
		["monitor", "abc-def-123", "found"],
		["monitor", "888-nvp-kbw", "cannot_move"],
		["other", "on-call-schedule:3653d3c6", "found"],
		["other", "log-pipeline:p1", "found"],
		["other", "log-archive:a1", "stays"],
		["other", "notebook:4758632", "stays"],
		["other", "rum", "cannot_move"],
		["other", "ci-visibility", "stays"],
		["other", "unused-metrics", "skipped"],
		["other", "distributions", "cannot_move"],
	])
	expect(repo.read(".maple-migration/datadog/alert-101.json")).toContain("p95:checkout.time")

	const sampled = await run("sample")
	expect(sampled, sampled.output).toMatchObject({ code: 0 })
	expect(maple.files.size).toBe(0)

	const uploaded = await run("upload")
	expect(uploaded, uploaded.output).toMatchObject({ code: 0 })
	expect(uploaded.output).not.toContain("DIFFERS")
	expect(uploaded.output).toContain(
		`datadog logs ${dayOf(daysAgo(1))} sent records=130 parts=1 tool_count=130\n`,
	)
	expect(uploaded.output).toContain(
		`datadog logs ${dayOf(daysAgo(3))} sent records=0 parts=0 tool_count=0\n`,
	)
	expect(uploaded.output).toContain(
		`datadog metrics ${dayOf(daysAgo(1))} sent records=864 parts=1 tool_count=unknown\n`,
	)

	expect(maple.recordsOf("datadog", "logs", dayOf(daysAgo(1)))[0]).toEqual({
		type: "log",
		time: daysAgo(1).toISOString(),
		service: "checkout-api",
		environment: "production",
		severity: "error",
		body: "order 0 failed",
		trace_id: 12174885344805365765n.toString(16).padStart(32, "0"),
		span_id: 17156680518146914707n.toString(16).padStart(16, "0"),
		attributes: {
			source: "nodejs",
			team: ["shop", "core"],
			constructor: "acme",
			tags: ["canary"],
			"http.request.method": "POST",
			"http.response.status_code": 500,
			"user.id": "42",
		},
		resource: { "host.name": "i-0123", "service.version": "1.4.0" },
		source_id: `AQAAAYAZ${daysAgo(1).getTime()}-0`,
	})
	expect(maple.recordsOf("datadog", "logs", dayOf(daysAgo(2)))[0]).toMatchObject({
		service: "nodejs",
		severity: "info",
		body: "",
		trace_id: "da6caabcd90e45fdb81f6655824a5f88",
		span_id: "83db1ad17e67dfe7",
	})

	const spans = maple.recordsOf("datadog", "traces")
	expect(spans[0]).toMatchObject({
		trace_id: "da6caabcd90e45fdb81f6655824a5f88",
		span_id: 12_345_678_901_234n.toString(16).padStart(16, "0"),
		name: "GET /orders",
		kind: "server",
		duration_ms: 4.218725,
		status: "ok",
		attributes: { "operation.name": "flask.request", "http.request.method": "GET", team: "shop" },
		resource: { "service.version": "1.4.0", "telemetry.sdk.language": "python" },
	})
	expect(spans[0]).not.toHaveProperty("parent_span_id")
	expect(spans[9]).toMatchObject({ trace_id: "1".repeat(32) })
	expect(spans.at(-1)).toMatchObject({
		trace_id: 290112412912323456789012345678901234567n.toString(16),
		parent_span_id: 12174885344805365765n.toString(16).padStart(16, "0"),
		duration_ms: 4,
		status: "error",
		status_message: "no stock",
		exception: { type: "ValueError", message: "no stock", stack: "Traceback" },
	})

	const points = Arr.filter(
		maple.recordsOf("datadog", "metrics", dayOf(daysAgo(1))),
		(record) => record.time === daysAgo(1, 0).toISOString(),
	)
	expect(points).toEqual([
		{
			type: "metric",
			time: daysAgo(1, 0).toISOString(),
			service: "checkout-api",
			environment: "production",
			name: "orders.created",
			kind: "counter",
			value: 3,
			attributes: { plan: "pro", aws_region: "eu" },
			resource: {},
		},
		expect.objectContaining({ name: "orders.created", value: 7 }),
		expect.objectContaining({
			name: "queue.size",
			kind: "gauge",
			service: "queue",
			resource: { "host.name": "i-0123" },
			value: 12,
		}),
		expect.objectContaining({ name: "queue.size.max", kind: "gauge", value: 24 }),
		expect.objectContaining({ name: "checkout.time.p95", kind: "gauge", unit: "s", value: 0.25 }),
		expect.objectContaining({ name: "checkout.time.count", kind: "counter", value: 2 }),
	])

	expect(maple.recordsOf("datadog", "issues")).toMatchObject([
		{
			source_id: "c1726a66",
			status: "open",
			count: 3,
			assignee_email: "john.doe@example.com",
			first_seen: daysAgo(40).toISOString(),
			exception: { type: "builtins.TypeError", stack: expect.stringContaining("orders.py") },
		},
		{ source_id: "d1726a66", status: "ignored", count: 1 },
	])
})

it("files a span that runs over midnight under the day it began", async () => {
	const maple = makeFakeMaple({ days: 2, services: ["checkout-api"] })
	const midnight = daysAgo(1, 0)
	const lasting = (startsBefore: number, ms: number, index: number) => {
		const at = after(midnight, -startsBefore)
		return span(at, index, { end_timestamp: after(at, ms).toISOString(), custom: { duration: ms * 1e6 } })
	}
	const spans = [
		lasting(1000, 1000, 1),
		lasting(1000, 2000, 2),
		lasting(1000, 10 * 60_000, 3),
		lasting(3_600_000, 5 * 3_600_000, 4),
		lasting(5000, 10, 5),
		span(midnight, 6),
		// Ends with the day that began at midnight.
		lasting(-(DAY_MS - 1000), 2000, 7),
		// Longer than the whole day after the one it began in.
		lasting(1000, DAY_MS + 3000, 8),
	]
	const { run } = await setUp(makeFakeDatadog({ spans }), maple)
	await run("inventory")
	const uploaded = await run("upload", "--signal", "traces")
	expect(uploaded, uploaded.output).toMatchObject({ code: 0 })
	expect(uploaded.output).not.toContain("DIFFERS")
	expect(uploaded.output).toContain(
		`datadog traces ${dayOf(daysAgo(2))} sent records=6 parts=1 tool_count=6\n`,
	)
	expect(uploaded.output).toContain(
		`datadog traces ${dayOf(midnight)} sent records=2 parts=1 tool_count=2\n`,
	)
	const ids = Arr.map(maple.recordsOf("datadog", "traces"), (record) => record.span_id)
	expect(new Set(ids).size).toBe(8)
})

it("reads every page once, also when many entries share a millisecond", async () => {
	const maple = makeFakeMaple({ days: 2, services: ["checkout-api"] })
	const midnight = daysAgo(1, 0)
	const datadog = makeFakeDatadog({
		// A page border falls into a crowd of the same time, and one log is exactly at midnight.
		logs: [
			...Arr.makeBy(10_000, (index) => log(after(midnight, Math.floor(index / 3000)), index)),
			log(after(midnight, -1), 1),
		],
		spans: Arr.makeBy(2001, (index) => span(after(midnight, Math.floor(index / 700)), index)),
	})
	const { run } = await setUp(datadog, maple)
	await run("inventory")
	const uploaded = await run("upload")
	expect(uploaded).toMatchObject({ code: 0 })
	// Datadog counts the log at midnight for both days.
	expect(uploaded.output).not.toContain("DIFFERS")
	const idsOf = (signal: "logs" | "traces", days: number, id: string) =>
		Arr.map(maple.recordsOf("datadog", signal, dayOf(daysAgo(days))), (record) => record[id])
	const logs = idsOf("logs", 1, "source_id")
	expect(logs).toHaveLength(10_000)
	expect(new Set(logs).size).toBe(10_000)
	expect(idsOf("logs", 2, "source_id")).toEqual([`AQAAAYAZ${midnight.getTime() - 1}-1`])
	expect(new Set(idsOf("traces", 1, "span_id")).size).toBe(2001)
	expect(idsOf("traces", 1, "span_id")).toHaveLength(2001)
})

it.each([
	["only what left the index", false],
	["everything", true],
])("reads each log once when Flex holds %s", async (_, isFlexForAll) => {
	const maple = makeFakeMaple({ days: 5, services: ["checkout-api"] })
	const datadog = makeFakeDatadog({
		logs: Arr.makeBy(3, (index) => log(after(daysAgo(1), index), index)),
		flex: Arr.makeBy(4, (index) => log(after(daysAgo(4), index), index)),
		isFlexForAll,
	})
	const { run } = await setUp(datadog, maple)
	expect(await run("inventory")).toMatchObject({ code: 0 })
	expect(maple.tools.get("datadog")?.signals?.[0]).toMatchObject({
		signal: "logs",
		days: daysSince(daysAgo(4)),
		records: 7,
	})
	const uploaded = await run("upload", "--signal", "logs")
	expect(uploaded).toMatchObject({ code: 0 })
	expect(uploaded.output).not.toContain("DIFFERS")
	expect(maple.recordsOf("datadog", "logs")).toHaveLength(7)
})

it("says that it only sees the indexes when Datadog refuses a search in Flex", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["checkout-api"] })
	const datadog = makeFakeDatadog({
		logs: Arr.makeBy(3, (index) => log(after(daysAgo(1), index), index)),
		before: ({ body }) =>
			body.includes('"storage_tier":"flex"')
				? Response.json({ errors: ["Flex Logs is not enabled"] }, { status: 403 })
				: undefined,
	})
	const { run } = await setUp(datadog, maple)
	const listed = await run("inventory")
	expect(listed).toMatchObject({ code: 0 })
	expect(listed.output).toContain("Datadog refuses to search Flex Logs (HTTP 403)")
	expect(maple.tools.get("datadog")?.signals?.[0]).toMatchObject({ signal: "logs", records: 3 })
})

it("offers as many days as the metric that goes back furthest", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["checkout-api"] })
	const metrics = Object.fromEntries(
		Arr.makeBy(22, (index) => [
			`shop.metric_${index}`,
			{
				type: "gauge" as const,
				since: daysAgo(index === 7 ? 60 : 5, 0),
				series: [{ tags: ["service:checkout-api"], value: 1 }],
			},
		]),
	)
	const { run } = await setUp(makeFakeDatadog({ metrics }), maple)
	const listed = await run("inventory")
	expect(listed).toMatchObject({ code: 0 })
	expect(listed.output).toContain("metrics: 22 queries per day")
	const holding = maple.tools.get("datadog")?.signals?.find(({ signal }) => signal === "metrics")
	expect(holding).toMatchObject({ days: 61 })
})

it("paces itself by the rate limit headers and gets through an outage", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["checkout-api"] })
	const outages = [
		() => new Response("upstream error", { status: 502 }),
		dropped,
		// An answer Datadog did not finish.
		() => Response.json({ data: [], meta: { status: "timeout" } }),
	]
	const datadog = makeFakeDatadog({
		logs: Arr.makeBy(26_000, (index) => log(after(daysAgo(1), index), index)),
		limit: 3,
		periodSeconds: 2,
		before: ({ path, body }) =>
			path === "/api/v2/logs/events/search" && body.includes("cursor")
				? outages.shift()?.()
				: undefined,
	})
	const { run } = await setUp(datadog, maple)
	await run("inventory")
	expect(await run("upload", "--signal", "logs")).toMatchObject({ code: 0 })
	expect(maple.recordsOf("datadog", "logs")).toHaveLength(26_000)
	expect(outages).toHaveLength(0)
	// It waited for the next window instead of running into the limit.
	expect(datadog.refusals()).toBe(0)
})

it("does not wait for the rate limit after an error of the server", async () => {
	const maple = makeFakeMaple({ days: 1, services: [] })
	let outages = 1
	const datadog = makeFakeDatadog({
		// The headers ask for up to an hour, with requests left.
		periodSeconds: 3600,
		before: () => (outages-- > 0 ? new Response("upstream error", { status: 502 }) : undefined),
	})
	const { run } = await setUp(datadog, maple)
	expect(await run("check")).toEqual({ code: 0, output: "access: ok for Datadog\n" })
})

it("names the missing scopes, the wrong site and the missing API key", async () => {
	const maple = makeFakeMaple({ days: 1, services: [] })
	const without = ["apm_read", "slos_read"]
	const datadog = makeFakeDatadog({ scopes: Arr.filter(SCOPES, (scope) => !without.includes(scope)) })
	const { repo, run } = await setUp(datadog, maple, { DD_APP_KEY: APP_KEY, DD_API_KEY: API_KEY })
	const checked = await run("check")
	expect(checked.code).toBe(4)
	expect(checked.output).toContain("The key has no apm_read, no slos_read")
	expect(maple.tools.get("datadog")).toMatchObject({
		state: "needs_access",
		note: "The key has no apm_read, no slos_read",
		access_url: expect.stringContaining("datadoghq.com"),
	})

	const checkWith = (env: Readonly<Record<string, string>>) =>
		repo.run(["check", "--adapter", "datadog.mjs"], env)
	expect((await checkWith({})).output).toContain("DD_APP_KEY (service access token")
	expect((await checkWith({ DD_APP_KEY: APP_KEY })).output).toContain("DD_API_KEY is missing")
	expect((await checkWith({ DD_APP_KEY: TOKEN, DD_SITE: "datadog.eu" })).output).toContain(
		"DD_SITE is datadog.eu. It has to be one of datadoghq.com, us3.datadoghq.com",
	)
	expect((await checkWith({ DD_APP_KEY: TOKEN, DD_SITE: "constructor" })).output).toContain(
		"DD_SITE is constructor. It has to be one of datadoghq.com",
	)
	// Never a key over plain HTTP, except to this machine.
	for (const site of ["http://api.datadoghq.eu", "http://localhost@datadog.example"]) {
		expect((await checkWith({ DD_APP_KEY: TOKEN, DD_SITE: site })).output).toContain(
			"It has to be one of datadoghq.com",
		)
	}
	const wrong = await checkWith({ DD_APP_KEY: "ddsat_wrong", DD_SITE: await serve(datadog.handler) })
	expect(wrong.code).toBe(4)
	expect(wrong.output).toContain("does not accept the key")
})

it("lists what it can without the optional scopes and says what it did not look at", async () => {
	const maple = makeFakeMaple({ days: 1, services: [] })
	const { run } = await setUp(makeFakeDatadog({ scopes: SCOPES.slice(0, 9) }), maple)
	const listed = await run("inventory")
	expect(listed).toMatchObject({ code: 0 })
	expect(listed.output).toContain("not looked at: notebooks. The key has no notebooks_read")
	expect(listed.output).toContain("not looked at: other products in use. The key has no usage_read")
	expect(maple.items.has("datadog alert 101")).toBe(true)
})

it("finds more issues than one answer holds", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["checkout-api"] })
	const issues = Arr.makeBy(250, (index) => ({
		id: `issue-${index}`,
		state: "OPEN" as const,
		errors: [after(daysAgo(200), index * 3_600_000), after(daysAgo(20), index * 3_600_000)],
	}))
	const { run } = await setUp(makeFakeDatadog({ issues }), maple)
	await run("inventory")
	expect(await run("upload", "--signal", "issues")).toMatchObject({ code: 0 })
	const found = maple.recordsOf("datadog", "issues")
	expect(new Set(Arr.map(found, (issue) => issue.source_id)).size).toBe(250)
	expect(found).toHaveLength(250)
	expect(Arr.every(found, (issue) => issue.count === 2)).toBe(true)
})

it("says when a day has more issues than Datadog lists", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["checkout-api"] })
	const issues = Arr.makeBy(120, (index) => ({
		id: `issue-${index}`,
		state: "OPEN" as const,
		errors: [daysAgo(20)],
	}))
	const { run } = await setUp(makeFakeDatadog({ issues }), maple)
	const listed = await run("inventory")
	expect(listed).toMatchObject({ code: 0 })
	expect(listed.output).toContain("Datadog lists 100 at a time")
})

it("keeps a metric apart from another one that has the name of its highest value", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["checkout-api"] })
	const metrics = {
		...METRICS,
		"queue.size.max": { ...METRICS["queue.size"], series: [{ tags: ["host:i-0123"], value: 40 }] },
		"queue.size.max_2": { ...METRICS["queue.size"], series: [{ tags: ["host:i-0123"], value: 50 }] },
	}
	const { run } = await setUp(makeFakeDatadog({ metrics }), maple)
	const listed = await run("inventory")
	expect(listed.output).toContain("is imported as queue.size.max_3")
	expect(await run("upload", "--signal", "metrics")).toMatchObject({ code: 0 })
	const values = new Map(
		Arr.map(maple.recordsOf("datadog", "metrics"), (record) => [record.name, record.value]),
	)
	expect(values.get("queue.size.max")).toBe(40)
	expect(values.get("queue.size.max_2")).toBe(50)
	expect(values.get("queue.size.max_3")).toBe(24)
})

// With many metrics only some are read for the estimate. The refused one is not among those.
it.each([0, 22])("lists the metrics Datadog refuses to hand out, next to %d others", async (others) => {
	const maple = makeFakeMaple({ days: 1, services: ["checkout-api"] })
	const metrics = {
		...METRICS,
		"checkout.time": { ...METRICS["checkout.time"], hasNoPercentiles: true },
		...Object.fromEntries(Arr.makeBy(others, (index) => [`shop.metric_${index}`, METRICS["queue.size"]])),
	}
	const { repo, run } = await setUp(makeFakeDatadog({ metrics }), maple)
	expect(await run("inventory")).toMatchObject({ code: 0 })
	expect(maple.items.get("datadog other refused-metrics")).toMatchObject({
		state: "cannot_move",
		reason: "Datadog answers their queries with an error: checkout.time.p95",
	})
	expect(repo.read(".maple-migration/datadog/other-refused-metrics.json")).toContain("p95:checkout.time")
})
