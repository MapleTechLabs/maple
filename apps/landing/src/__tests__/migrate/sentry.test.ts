import { Array as Arr } from "effect"
import { expect, it, vi } from "vitest"
import { errorRow, issue, logRow, makeFakeSentry, ORG, TOKEN } from "./fake-sentry"
import { CODE, KEY, makeFakeMaple } from "./fake-maple"
import { dropped, repository, serve, shipped } from "./kit"

// Every test starts several processes.
vi.setConfig({ testTimeout: 60_000 })

const DAY_MS = 86_400_000
const daysAgo = (days: number, hour = 12) => {
	const at = new Date(Date.now() - days * DAY_MS)
	at.setUTCHours(hour, 0, 0, 0)
	return at
}
const dayOf = (at: Date) => at.toISOString().slice(0, 10)

const setUp = async (
	sentry: ReturnType<typeof makeFakeSentry>,
	maple: ReturnType<typeof makeFakeMaple>,
	runtime?: string,
) => {
	const repo = repository([shipped("sentry.mjs")], runtime)
	const env = { SENTRY_AUTH_TOKEN: TOKEN, SENTRY_ORG: ORG, SENTRY_URL: await serve(sentry.handler) }
	const connected = await repo.run(["connect", CODE, "--api", await serve(maple.handler)])
	expect(connected).toMatchObject({ code: 0 })
	const outputs = [connected.output]
	const run = async (...args: ReadonlyArray<string>) => {
		const ran = await repo.run([...args, "--adapter", "sentry.mjs"], env)
		outputs.push(ran.output)
		expect(ran.output).not.toContain(TOKEN)
		expect(ran.output).not.toContain(KEY)
		return ran
	}
	return { repo, run, outputs }
}

it.each(["node", "bun"])("moves an organization's past with %s", async (runtime) => {
	const maple = makeFakeMaple({ days: 3, services: ["checkout-api", "web"] })
	const sentry = makeFakeSentry({
		errors: Arr.flatMap([1, 2], (days) =>
			Arr.makeBy(130, (index) =>
				// The first one is exactly at midnight, where Sentry also counts it for the day before.
				errorRow(new Date(daysAgo(days, 0).getTime() + index * 1000), index),
			),
		),
		logs: Arr.makeBy(20, (index) => logRow(new Date(daysAgo(1).getTime() + index), index)),
		issues: [
			issue("1"),
			issue("2", {
				status: "resolved",
				assignedTo: { type: "team", id: "3", name: "core" },
				numComments: 0,
			}),
			issue("404", {
				status: "ignored",
				assignedTo: null,
				statusDetails: { ignoreUntil: "2027-01-01T00:00:00Z" },
			}),
			issue("3", { issueCategory: "performance" }),
		],
	})
	const { repo, run, outputs } = await setUp(sentry, maple, runtime)
	repo.write(".maple-migration/services.json", '{ "web-frontend": "web" }')

	expect(await run("check")).toEqual({ code: 0, output: "access: ok for Sentry\n" })

	expect(await run("inventory")).toMatchObject({ code: 0 })
	expect(maple.tools.get("sentry")).toMatchObject({
		state: "read",
		adapter: "ready",
		signals: [
			{ signal: "logs", days: 3, records: 280, unavailable: null },
			{ signal: "issues", records: 3 },
			{
				signal: "traces",
				days: null,
				records: null,
				unavailable: expect.stringContaining("no export for traces"),
			},
		],
	})
	expect(Arr.map([...maple.items.values()], (item) => [item.kind, item.source_id, item.state])).toEqual([
		["dashboard", "1", "found"],
		["dashboard", "2", "skipped"],
		["alert", "monitor:123", "skipped"],
		["alert", "monitor:124", "found"],
		["monitor", "monitor:125", "found"],
		["alert", "alert:456", "found"],
		["monitor", "cron:nightly-invoices", "found"],
		["other", "replays", "cannot_move"],
		["other", "unlisted-fields", "cannot_move"],
		["other", "other-issues", "cannot_move"],
	])
	expect(repo.read(".maple-migration/sentry/dashboard-1.json")).toContain("Errors by release")

	const sampled = await run("sample")
	expect(sampled).toMatchObject({ code: 0 })
	expect(sampled.output).toContain("services: checkout-api, web\n")
	expect(maple.files.size).toBe(0)

	const uploaded = await run("upload")
	expect(uploaded, uploaded.output).toMatchObject({ code: 0 })
	expect(uploaded.output).toContain(
		`sentry logs ${dayOf(daysAgo(1))} sent records=150 parts=1 tool_count=150\n`,
	)
	expect(uploaded.output).toContain(
		`sentry logs ${dayOf(daysAgo(3))} sent records=0 parts=0 tool_count=0\n`,
	)
	expect(uploaded.output).not.toContain("DIFFERS")
	expect(uploaded.output).toContain("waiting: sentry logs")
	expect(maple.recordsOf("sentry", "logs", dayOf(daysAgo(2)))).toHaveLength(130)
	expect(maple.recordsOf("sentry", "logs")[0]).toMatchObject({
		service: "checkout-api",
		severity: "error",
		attributes: { "exception.type": "TypeError", "sentry.issue": "CHECKOUT-API-1" },
		resource: { "service.version": "checkout@1.4.0" },
	})
	expect(maple.recordsOf("sentry", "logs")).toContainEqual(
		expect.objectContaining({
			body: "order 7 accepted",
			time: new Date(daysAgo(1).getTime() + 7).toISOString().replace("Z", "123Z"),
		}),
	)
	expect(maple.recordsOf("sentry", "issues")).toMatchObject([
		{
			source_id: "1",
			status: "open",
			environment: "production",
			assignee_email: "john.doe@example.com",
			count: 150,
			exception: {
				stack: [
					"TypeError: Cannot read properties of undefined (reading 'id')",
					"    at createOrder (/app/orders.js:42:18)",
					"    at handle (/app/server.js:10:3)",
				].join("\n"),
			},
			comments: [{ author: "John Doe", body: "Only happens for guests." }],
		},
		{ source_id: "2", status: "resolved", comments: [] },
		{
			source_id: "404",
			status: "ignored",
			ignored_until: "2027-01-01T00:00:00Z",
			exception: { type: "TypeError" },
		},
	])
	if (process.env.PRINT_RUN) process.stdout.write(outputs.join("---\n"))
})

it("paces itself by the rate limit headers and gets through an outage", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["checkout-api"] })
	let outages = 2
	const sentry = makeFakeSentry({
		errors: Arr.makeBy(900, (index) => errorRow(new Date(daysAgo(1).getTime() + index * 1000), index)),
		limit: 4,
		before: (request) => {
			if (!request.search.has("cursor") || outages === 0) return undefined
			outages -= 1
			return outages === 1 ? new Response("upstream error", { status: 502 }) : dropped()
		},
	})
	const { run } = await setUp(sentry, maple)
	await run("inventory")
	expect(await run("upload", "--signal", "logs")).toMatchObject({ code: 0 })
	expect(maple.recordsOf("sentry", "logs")).toHaveLength(900)
	// It waited for the next window instead of running into the limit.
	expect(sentry.refusals()).toBe(0)
})

it("names the missing scope and asks for access", async () => {
	const maple = makeFakeMaple({ days: 1, services: [] })
	const { repo, run } = await setUp(makeFakeSentry({ scopes: ["org:read"] }), maple)
	const checked = await run("check")
	expect(checked.code).toBe(4)
	expect(checked.output).toContain("The token has no event:read and no alerts:read")
	expect(maple.tools.get("sentry")).toMatchObject({
		state: "needs_access",
		access_url: expect.stringContaining("sentry.io"),
	})

	const unset = await repo.run(["check", "--adapter", "sentry.mjs"])
	expect(unset.code).toBe(4)
	expect(unset.output).toContain("SENTRY_AUTH_TOKEN (token with org:read, event:read and alerts:read)")
	// The Migration page shows the note, so it says how to make the token.
	expect(maple.tools.get("sentry")).toMatchObject({
		note: expect.stringMatching(
			/^Missing: SENTRY_AUTH_TOKEN, SENTRY_ORG\. How: Create New Integration.*bottom$/u,
		),
	})
})

it("splits a range that holds too many rows", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["checkout-api"] })
	const start = daysAgo(1, 0)
	const sentry = makeFakeSentry({
		errors: Arr.makeBy(6000, (index) => errorRow(new Date(start.getTime() + index * 10_000), index)),
	})
	const { run } = await setUp(sentry, maple)
	await run("inventory")
	expect(await run("upload", "--signal", "logs")).toMatchObject({ code: 0 })
	const ids = Arr.map(maple.recordsOf("sentry", "logs"), (record) => record.source_id)
	expect(ids).toHaveLength(6000)
	expect(new Set(ids).size).toBe(6000)
})

it("sends the issues seen last first, also from a server without monitors", async () => {
	const maple = makeFakeMaple({ days: 1, services: ["checkout-api"] })
	const sentry = makeFakeSentry({
		isOld: true,
		issues: [
			issue("1", { lastSeen: "2026-10-01T00:00:00Z" }),
			issue("2", { lastSeen: "2026-12-01T00:00:00Z" }),
			issue("3", { lastSeen: "2026-11-01T00:00:00Z" }),
		],
	})
	const { run } = await setUp(sentry, maple)
	expect(await run("check")).toMatchObject({ code: 0 })
	expect(await run("inventory")).toMatchObject({ code: 0 })
	expect(maple.items.get("sentry alert alert-rules")).toMatchObject({
		state: "cannot_move",
		reason: expect.stringContaining("alert rules"),
	})
	expect(await run("upload")).toMatchObject({ code: 0 })
	expect(Arr.map(maple.recordsOf("sentry", "issues"), (record) => record.source_id)).toEqual([
		"2",
		"3",
		"1",
	])
})
