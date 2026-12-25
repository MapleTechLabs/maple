import { Array as Arr } from "effect"
import { expect, it, vi } from "vitest"
import { CODE, KEY, makeFakeMaple } from "./fake-maple"
import { event, issue, log, makeFakePosthog, PROJECT, SCOPES, span, TOKEN } from "./fake-posthog"
import { repository, serve, shipped } from "./kit"

// Every test starts several processes.
vi.setConfig({ testTimeout: 60_000 })

const DAY_MS = 86_400_000
const daysAgo = (days: number, hour = 12) => {
	const at = new Date(Date.now() - days * DAY_MS)
	at.setUTCHours(hour, 0, 0, 0)
	return at
}
const later = (at: Date, ms: number) => new Date(at.getTime() + ms)
const dayOf = (at: Date) => at.toISOString().slice(0, 10)

const setUp = async (
	posthog: ReturnType<typeof makeFakePosthog>,
	maple: ReturnType<typeof makeFakeMaple>,
	runtime?: string,
	speed = "1",
) => {
	const repo = repository([shipped("posthog.mjs")], runtime)
	const env = {
		CLOCK_SPEED: speed,
		POSTHOG_PERSONAL_API_KEY: TOKEN,
		POSTHOG_PROJECT_ID: PROJECT,
		POSTHOG_URL: await serve(posthog.handler),
	}
	expect(await repo.run(["connect", CODE, "--api", await serve(maple.handler)])).toMatchObject({ code: 0 })
	const run = async (...args: ReadonlyArray<string>) => {
		const ran = await repo.run([...args, "--adapter", "posthog.mjs"], env)
		for (const secret of [TOKEN, KEY, "must-never-be-printed"]) expect(ran.output).not.toContain(secret)
		return ran
	}
	return { repo, run }
}

const idsOf = (maple: ReturnType<typeof makeFakeMaple>, signal: "events" | "logs" | "traces", day?: string) =>
	Arr.map(maple.recordsOf("posthog", signal, day), (record) => record.source_id)

it.each(["node", "bun"])("moves a project's past with %s", async (runtime) => {
	const maple = makeFakeMaple({ days: 3, services: ["storefront", "checkout-api"] })
	const noon = daysAgo(1)
	const browser = { $lib: "web", $session_id: "session-1", $device_id: "device-1", $browser: "Chrome" }
	const posthog = makeFakePosthog({
		events: [
			event(1, noon, {
				event: "$pageview",
				distinctId: "device-1",
				properties: {
					...browser,
					$current_url: "https://shop.example/cart",
					$is_identified: false,
					$ip: "192.0.2.1",
					$active_feature_flags: ["new-checkout"],
				},
			}),
			event(2, later(noon, 1000), {
				event: "$identify",
				properties: {
					...browser,
					$anon_distinct_id: "device-1",
					$set: { email: "jane@example.com" },
				},
			}),
			event(3, later(noon, 2000)),
			event(4, later(noon, 3000), {
				event: "$screen",
				properties: { $lib: "web", $screen_name: "Checkout" },
			}),
			event(5, later(noon, 4000), { event: "$autocapture", properties: browser }),
			event(6, later(noon, 5000), { event: "$ai_generation", properties: browser }),
			event(7, later(noon, 6000), { event: "$pageview", properties: browser }),
			event(8, later(noon, 7000), { event: "$exception", properties: browser }),
			...Arr.makeBy(20, (index) => event(100 + index, later(daysAgo(2, 0), index))),
		],
		logs: [log(1, noon)],
		spans: [span(0, noon), span(1, noon)],
		issues: [
			issue("one"),
			issue("two", { status: "resolved", severity: "critical" }),
			issue("gone", { status: "suppressed", severity: null, last_seen: null }),
		],
	})
	const { repo, run } = await setUp(posthog, maple, runtime)
	repo.write(".maple-migration/services.json", '{ "web": "storefront", "posthog-node": "checkout-api" }')

	expect(await run("check")).toEqual({ code: 0, output: "access: ok for PostHog\n" })

	const listed = await run("inventory")
	expect(listed, listed.output).toMatchObject({ code: 0 })
	expect(maple.tools.get("posthog")).toMatchObject({
		state: "read",
		adapter: "ready",
		signals: [
			{ signal: "events", days: 3, records: 25, unavailable: null },
			{ signal: "issues", days: 90, records: 3 },
			{ signal: "logs", records: 1 },
			{ signal: "traces", records: 2 },
			{ signal: "metrics", records: null, unavailable: expect.stringContaining("1,000 points") },
		],
	})
	const items = Arr.map([...maple.items.values()], (item) => [item.kind, item.source_id, item.state])
	expect(items).toHaveLength(114)
	expect(items.slice(100)).toEqual([
		["dashboard", "101", "found"],
		["dashboard", "insight:alone111", "found"],
		["alert", "0192-alert", "found"],
		["alert", "logs:0193-logs", "found"],
		["alert", "errors:f2", "found"],
		["other", "feature-flags", "stays"],
		["other", "surveys", "stays"],
		["other", "cohorts", "cannot_move"],
		["other", "destinations", "stays"],
		["other", "session-recordings", "cannot_move"],
		["other", "event:$autocapture", "cannot_move"],
		["other", "event:$ai_generation", "cannot_move"],
		["other", "event:$exception", "cannot_move"],
		["other", "person-properties", "cannot_move"],
	])
	const definition = repo.read(".maple-migration/posthog/dashboard-1.json")
	expect(definition).toContain("TrendsQuery")
	expect(definition).not.toContain('"result"')

	const sampled = await run("sample")
	expect(sampled, sampled.output).toMatchObject({ code: 0 })
	expect(sampled.output).toContain("services: storefront, checkout-api\n")
	expect(maple.files.size).toBe(0)

	posthog.intervals.length = 0
	const uploaded = await run("upload")
	expect(uploaded, uploaded.output).toMatchObject({ code: 0 })
	expect(uploaded.output).not.toContain("DIFFERS")
	expect(uploaded.output).toContain(`posthog events ${dayOf(noon)} sent records=5 parts=1 tool_count=5\n`)
	// An empty day costs no export, and a full one exactly one.
	expect(uploaded.output).toContain(
		`posthog events ${dayOf(daysAgo(3))} sent records=0 parts=0 tool_count=0\n`,
	)
	expect(posthog.intervals).toEqual([dayOf(noon), dayOf(daysAgo(2))])
	expect(posthog.leaks()).toBe(0)

	const [view, identify, placed, screen, bare] = maple.recordsOf("posthog", "events", dayOf(noon))
	expect(view).toEqual({
		type: "event",
		time: noon.toISOString().replace("Z", "000Z"),
		name: "$pageview",
		anonymous_id: "device-1",
		session_id: "session-1",
		service: "storefront",
		url: "https://shop.example/cart",
		properties: { $browser: "Chrome" },
		source_id: event(1, noon).uuid,
	})
	expect(identify).toMatchObject({ name: "$identify", user_id: "user_7", anonymous_id: "device-1" })
	expect(JSON.stringify(identify)).not.toContain("jane@example.com")
	expect(placed).toMatchObject({
		name: "order placed",
		user_id: "user_7",
		service: "checkout-api",
		properties: { plan: "pro", items: 2 },
	})
	expect(screen).toMatchObject({ name: "$screen", url: "Checkout" })
	expect(bare).toMatchObject({ name: "pageview" })

	expect(maple.recordsOf("posthog", "logs")).toMatchObject([
		{
			service: "checkout-api",
			environment: "production",
			severity: "info",
			trace_id: "da6caabcd90e45fdb81f6655824a5f88",
			attributes: { "http.method": "POST", "otel.scope.name": "orders" },
		},
	])
	expect(maple.recordsOf("posthog", "logs")[0]).not.toHaveProperty("span_id")
	expect(maple.recordsOf("posthog", "traces")).toMatchObject([
		{ span_id: "0000000000000001", kind: "server", status: "error", duration_ms: 12.5 },
		{ parent_span_id: "0000000000000001", exception: { type: "TypeError", message: "id of undefined" } },
	])
	expect(maple.recordsOf("posthog", "issues")).toMatchObject([
		{
			source_id: "one",
			status: "open",
			level: "error",
			service: "storefront",
			count: 150,
			url: expect.stringContaining(`/project/${PROJECT}/error_tracking/one`),
			exception: {
				type: "TypeError",
				stack: [
					"TypeError: Cannot read properties of undefined (reading 'id')",
					"    at createOrder (orders.js:42:3)",
					"    at handle (server.js:10:3)",
				].join("\n"),
			},
		},
		{ source_id: "two", status: "resolved", level: "fatal" },
		{
			source_id: "gone",
			status: "ignored",
			last_seen: "2026-11-06T21:19:55Z",
			exception: { type: "TypeError" },
		},
	])
	expect(maple.recordsOf("posthog", "issues")[2]?.exception).not.toHaveProperty("stack")
})

it("hands out every record once when many share a time at a border", async () => {
	const maple = makeFakeMaple({ days: 2, services: ["checkout-api"] })
	const midnight = daysAgo(1, 0)
	const noon = daysAgo(1)
	const posthog = makeFakePosthog({
		events: [
			event(1, later(midnight, -1)),
			event(2, midnight),
			...Arr.makeBy(2500, (index) => event(100 + index, noon)),
			// Sent again a day later, because the app did not see the answer.
			event(100, noon, { arrived: later(noon, DAY_MS / 2) }),
		],
		logs: [log(1, midnight), ...Arr.makeBy(2500, (index) => log(100 + index, noon))],
		spans: Arr.makeBy(1500, (index) => span(index, noon)),
		rowsPerFile: 700,
	})
	const { run } = await setUp(posthog, maple)
	await run("inventory")
	const uploaded = await run("upload")
	expect(uploaded, uploaded.output).toMatchObject({ code: 0 })
	expect(uploaded.output).not.toContain("DIFFERS")
	for (const [signal, count] of [
		["events", 2501],
		["logs", 2501],
	] as const) {
		const ids = idsOf(maple, signal, dayOf(noon))
		expect(ids).toHaveLength(count)
		expect(new Set(ids).size).toBe(count)
	}
	expect(idsOf(maple, "events", dayOf(later(midnight, -1)))).toHaveLength(1)
	const spans = Arr.map(maple.recordsOf("posthog", "traces"), (record) => record.span_id)
	expect(spans).toHaveLength(1500)
	expect(new Set(spans).size).toBe(1500)
})

it("finds events that reached PostHog days later and exports each day once", async () => {
	const maple = makeFakeMaple({ days: 5, services: ["checkout-api"] })
	const noon = daysAgo(5)
	const posthog = makeFakePosthog({
		events: [
			// So many that the last one is less than one in a thousand.
			...Arr.makeBy(2000, (index) => event(1000 + index, noon)),
			event(20, noon, { arrived: later(noon, DAY_MS) }),
			event(21, noon, { arrived: later(noon, 3 * DAY_MS) }),
			...Arr.makeBy(10, (index) => event(30 + index, daysAgo(4))),
		],
	})
	const { run } = await setUp(posthog, maple)
	await run("inventory")
	posthog.intervals.length = 0
	const uploaded = await run("upload")
	expect(uploaded.output).toContain(
		`posthog events ${dayOf(noon)} sent records=2002 parts=1 tool_count=2002\n`,
	)
	expect(uploaded.output).toContain(
		`posthog events ${dayOf(daysAgo(4))} sent records=10 parts=1 tool_count=10\n`,
	)
	expect(posthog.intervals).toEqual([dayOf(daysAgo(4)), dayOf(noon), dayOf(daysAgo(2))])
})

it("goes on after broken downloads and refused requests", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["checkout-api"] })
	const posthog = makeFakePosthog({
		events: Arr.makeBy(3000, (index) => event(index, later(daysAgo(1), index))),
		rowsPerFile: 3000,
		refuseEvery: 9,
		brokenDownloads: 3,
	})
	const { run } = await setUp(posthog, maple)
	expect(await run("inventory")).toMatchObject({ code: 0 })
	const uploaded = await run("upload", "--signal", "events")
	expect(uploaded, uploaded.output).toMatchObject({ code: 0 })
	expect(uploaded.output).toContain("the download broke off after")
	expect(new Set(idsOf(maple, "events")).size).toBe(3000)
	expect(idsOf(maple, "events")).toHaveLength(3000)
	expect(posthog.refusals()).toBeGreaterThan(0)
})

it("stops at a row it can't read", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["checkout-api"] })
	const posthog = makeFakePosthog({
		events: Arr.makeBy(3, (index) => event(index, later(daysAgo(1), index))),
		brokenRow: 1,
	})
	const { run } = await setUp(posthog, maple)
	const listed = await run("inventory")
	expect(listed.code, listed.output).toBe(1)
	expect(listed.output).toContain("after 1 rows")
	expect(listed.output).not.toContain("after 2 rows")
})

it("names what the key is missing", async () => {
	const maple = makeFakeMaple({ days: 1, services: [] })
	const without = ["batch_export:write", "survey:read"]
	const scopes = Arr.filter(SCOPES, (scope) => !without.includes(scope))
	const { repo, run } = await setUp(makeFakePosthog({ scopes }), maple)
	const checked = await run("check")
	expect(checked.code).toBe(4)
	expect(checked.output).toContain("The key has no batch_export:write, no survey:read")
	expect(maple.tools.get("posthog")).toMatchObject({
		state: "needs_access",
		access_url: expect.stringContaining("posthog.com"),
	})
	// Never a list with a silent hole.
	expect(await run("inventory")).toMatchObject({ code: 4 })

	const unset = await repo.run(["check", "--adapter", "posthog.mjs"])
	expect(unset.code).toBe(4)
	expect(unset.output).toContain("POSTHOG_PERSONAL_API_KEY (personal API key")

	const url = await serve(makeFakePosthog({}).handler)
	const env = { POSTHOG_PERSONAL_API_KEY: TOKEN, POSTHOG_PROJECT_ID: "1", POSTHOG_URL: url }
	const wrongProject = await repo.run(["check", "--adapter", "posthog.mjs"], env)
	expect(wrongProject.output).toContain("has no project 1 for this key")
	const wrongKey = await repo.run(["check", "--adapter", "posthog.mjs"], {
		...env,
		POSTHOG_PERSONAL_API_KEY: "phx_wrong",
	})
	expect(wrongKey.output).toContain("does not accept POSTHOG_PERSONAL_API_KEY")
})

it("leaves out spans without a valid id and says so", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["checkout-api"] })
	const noon = daysAgo(1)
	const spans = [
		span(0, noon),
		{ ...span(1, noon), span_id: "0000000000000000" },
		{ ...span(2, noon), trace_id: "" },
	]
	const { run } = await setUp(makeFakePosthog({ spans }), maple)
	await run("inventory")
	const uploaded = await run("upload", "--signal", "traces")
	expect(uploaded, uploaded.output).toMatchObject({ code: 0 })
	expect(uploaded.output).toContain(
		`2 spans of ${dayOf(noon)} have no valid trace or span id and are left out`,
	)
	expect(maple.recordsOf("posthog", "traces")).toMatchObject([{ span_id: "0000000000000001" }])
})

it("cuts names that are longer than Maple takes", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["checkout-api"] })
	const noon = daysAgo(1)
	const long = "x".repeat(501)
	const resource_attributes = { "service.name": long, "deployment.environment": long }
	const { run } = await setUp(
		makeFakePosthog({
			logs: [{ ...log(1, noon), resource_attributes }],
			spans: [{ ...span(0, noon), service_name: long, resource_attributes }],
		}),
		maple,
	)
	await run("inventory")
	const uploaded = await run("upload")
	expect(uploaded, uploaded.output).toMatchObject({ code: 0 })
	const cut = { service: "x".repeat(500), environment: "x".repeat(500) }
	expect(maple.recordsOf("posthog", "logs")).toMatchObject([cut])
	expect(maple.recordsOf("posthog", "traces")).toMatchObject([cut])
})

it("says that it still waits for a long export", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["checkout-api"] })
	const posthog = makeFakePosthog({ events: [event(1, daysAgo(1))], runningPolls: 9 })
	const { run } = await setUp(posthog, maple, undefined, "1000")
	await run("inventory")
	const uploaded = await run("upload")
	expect(uploaded, uploaded.output).toMatchObject({ code: 0 })
	expect(uploaded.output).toContain(`still making its export of ${dayOf(daysAgo(1))}, 1 min so far`)
})

it("stops and says why when an export failed", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["checkout-api"] })
	const { run } = await setUp(makeFakePosthog({ events: [event(1, daysAgo(1))], ends: "Failed" }), maple)
	const failed = await run("inventory")
	expect(failed.code).toBe(1)
	expect(failed.output).toContain("ended as Failed: The export ran out of memory")
})
