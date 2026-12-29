import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest"
import { Array as Arr, Context, Effect, Number as Num, Schema, String as Str } from "effect"
import { WarehouseExecutor, productEventsFunnel } from "@maple/query-engine/observability"
import { CH } from "@maple/query-engine"
import { OrgId } from "@maple/domain/http"

import type { McpToolResult } from "../types"
import { compiledQueryOf } from "@maple/query-engine/execution"
import { installFakeWarehouse, restoreWarehouse, type FixtureRule } from "../../__evals__/fake-warehouse"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"

// Both tools run through the registry the way a client reaches them, against a fake warehouse
// that answers the funnel read with two steps and the event-name read with one custom event.
/** Every funnel query reads its rows under this alias; the event-name read does not. */
const isFunnelRead = (sql: string): boolean => Str.includes("funnel_events")(sql)

/** The identity coverage read: the one query that counts events per identity. */
const isCoverageRead = (sql: string): boolean => Str.includes("withSession")(sql)

/** Every statement a call issued, so a test can tell which reads ran. */
const issued: Array<string> = []

const fixtures: FixtureRule[] = [
	{
		match: (sql) => {
			issued.push(sql)
			return false
		},
		rows: [],
	},
	// A second step nobody reaches; the detail reads below still answer for it.
	{
		match: (sql) =>
			Str.includes("unreached_step")(sql) &&
			isFunnelRead(sql) &&
			!Str.includes("sinceStartP50Ms")(sql) &&
			!/\bAS next\b/.test(sql),
		rows: [
			{ step: 1, count: 25 },
			{ step: 2, count: 0 },
		],
	},
	// Seven events with a session and no visitor id: by visitor nobody can match.
	{
		match: (sql) => Str.includes("anon_step")(sql) && isCoverageRead(sql),
		rows: [
			{ step: 1, events: 7, withPerson: 0, withUser: 0, withVisitor: 0, withGroup: 0, withSession: 7 },
		],
	},
	{ match: (sql) => Str.includes("anon_step")(sql), rows: [] },
	// A step whose events mostly carry the account, and three of ten thousand a user id.
	{
		match: (sql) => Str.includes("mostly_account")(sql) && isCoverageRead(sql),
		rows: [
			{
				step: 1,
				events: 100,
				withPerson: 100,
				withUser: 100,
				withVisitor: 100,
				withGroup: 100,
				withSession: 100,
			},
			{
				step: 2,
				events: 10_000,
				withPerson: 3,
				withUser: 3,
				withVisitor: 0,
				withGroup: 9_000,
				withSession: 0,
			},
		],
	},
	{
		match: (sql) => Str.includes("mostly_account")(sql) && isFunnelRead(sql),
		rows: [
			{ step: 1, count: 80 },
			{ step: 2, count: 0 },
		],
	},
	// A billing event that carries the account and no user, after a step that carries both.
	{
		match: (sql) => Str.includes("billing_only")(sql) && isCoverageRead(sql),
		rows: [
			{
				step: 1,
				events: 30,
				withPerson: 30,
				withUser: 30,
				withVisitor: 30,
				withGroup: 30,
				withSession: 30,
			},
			{
				step: 2,
				events: 18,
				withPerson: 0,
				withUser: 0,
				withVisitor: 0,
				withGroup: 18,
				withSession: 0,
			},
		],
	},
	{
		match: (sql) => Str.includes("billing_only")(sql) && isFunnelRead(sql),
		rows: [
			{ step: 1, count: 25 },
			{ step: 2, count: 0 },
		],
	},
	{
		match: (sql) => /product_events/i.test(sql) && Str.includes("fromNode")(sql),
		rows: [
			{ hop: 1, fromNode: "", toNode: "/pricing", count: 90 },
			...Arr.makeBy(14, (index) => ({
				hop: 2,
				fromNode: "/pricing",
				toNode: `/page-${index}`,
				count: Num.subtract(40, index),
			})),
		],
	},
	{
		match: (sql) => /product_events/i.test(sql) && Str.includes("collapsed.test")(sql),
		rows: [
			{ eventName: "page_view", kind: "navigation", count: 40, sessions: 12, persons: 0, groups: 0 },
		],
	},
	// One signed-in person over several sessions.
	{
		match: (sql) => /product_events/i.test(sql) && Str.includes("returning.test")(sql),
		rows: [
			{ eventName: "signup_completed", kind: "custom", count: 1, sessions: 1, persons: 1, groups: 0 },
			{ eventName: "report_exported", kind: "custom", count: 4, sessions: 3, persons: 1, groups: 0 },
		],
	},
	// A person's event and an account's event, with no id in common.
	{
		match: (sql) => /product_events/i.test(sql) && Str.includes("disjoint.test")(sql),
		rows: [
			{ eventName: "signup_completed", kind: "custom", count: 9, sessions: 9, persons: 9, groups: 0 },
			{ eventName: "plan_started", kind: "custom", count: 6, sessions: 0, persons: 0, groups: 6 },
		],
	},
	// More names than the tool reads.
	{
		match: (sql) => /product_events/i.test(sql) && Str.includes("busy.test")(sql),
		rows: Arr.makeBy(201, (index) => ({
			eventName: `event_${index}`,
			kind: "custom",
			count: Num.subtract(500, index),
			sessions: 1,
			persons: 1,
			groups: 0,
		})),
	},
	// The breakdown read names the attribute it groups by.
	{
		match: (sql) => isFunnelRead(sql) && Str.includes("'plan'")(sql),
		rows: [{ group: "pro", step: 1, count: 10 }],
	},
	// The warehouse gives up on one funnel's detail reads; its counts still come back.
	{
		match: (sql) => Str.includes("slow_details")(sql) && Str.includes("sinceStartP50Ms")(sql),
		failure: { message: "Timeout exceeded", type: "TIMEOUT_EXCEEDED" },
	},
	// The two detail reads: the time between steps, then where the drop-offs went.
	{
		match: (sql) => Str.includes("sinceStartP50Ms")(sql),
		rows: [
			{
				step: 2,
				p50Ms: 99_000_000,
				p90Ms: 190_000_000,
				sinceStartP50Ms: 99_000_000,
				sinceStartP90Ms: 190_000_000,
			},
		],
	},
	{
		match: (sql) => /\bAS next\b/.test(sql) && isFunnelRead(sql),
		rows: [
			{ step: 2, next: "/welcome", count: 45 },
			{ step: 2, next: "", count: 15 },
		],
	},
	{
		match: (sql) => isFunnelRead(sql),
		rows: [
			{ step: 1, count: 100 },
			{ step: 2, count: 40 },
		],
	},
	{
		match: (sql) => /product_events/i.test(sql),
		rows: [
			{ eventName: "signup_completed", kind: "custom", count: 12, sessions: 10, persons: 9, groups: 4 },
			// A billing webhook's event: the account, and nobody.
			{ eventName: "plan_started", kind: "custom", count: 6, sessions: 0, persons: 0, groups: 6 },
		],
	},
]

let rt: EvalRuntime

beforeAll(() => {
	installFakeWarehouse(fixtures)
	rt = makeEvalRuntime()
})

afterAll(async () => {
	restoreWarehouse()
	await rt.dispose()
})

const call = (name: string, params: Record<string, unknown>) =>
	runToolDirect(rt, name, params) as Promise<McpToolResult>

describe("query_funnel validation", () => {
	it("rejects malformed steps_json as a parameter error", async () => {
		const result = await call("query_funnel", { steps_json: "not json" })
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("steps_json")
	})
})

describe("list_product_events output", () => {
	it("says when every event collapses onto one person", async () => {
		const result = await call("list_product_events", { host: "collapsed.test" })
		expect(markdown(result)).toContain("carry no VisitorId or UserId")
		const healthy = await call("list_product_events", {})
		expect(markdown(healthy)).not.toContain("carry no VisitorId")
	})

	it("suggests a funnel counted by the key its events carry", async () => {
		const funnel = (text: string) => Str.split("Next:")(text).at(-1) ?? ""
		// plan_started carries the account alone; by person the second step would be nobody.
		expect(funnel(markdown(await call("list_product_events", {})))).toContain('key_by="group"')
		expect(funnel(markdown(await call("list_product_events", { host: "collapsed.test" })))).toContain(
			'key_by="session"',
		)
	})

	it("keeps counting by person when one person spans several sessions", async () => {
		const text = markdown(await call("list_product_events", { host: "returning.test" }))
		expect(text).toContain("query_funnel")
		expect(text).not.toContain("key_by=")
		expect(text).not.toContain("carry no VisitorId")
	})

	it("suggests no funnel for two events that share no id", async () => {
		const text = markdown(await call("list_product_events", { host: "disjoint.test" }))
		expect(text).toContain("plan_started")
		expect(text).not.toContain("steps_json")
	})

	it("claims there are no custom events only for a full, unfiltered list", async () => {
		const filtered = markdown(await call("list_product_events", { host: "collapsed.test" }))
		expect(filtered).not.toContain("Only page views so far")
		expect(filtered).toContain('host="collapsed.test"')
		expect(filtered).toContain("start_time=")
	})

	it("says when more names matched than it lists", async () => {
		const cut = await call("list_product_events", { limit: 1 })
		expect(markdown(cut)).toContain("more matched")
		expect(markdown(await call("list_product_events", {}))).not.toContain("more matched")
		// A search only sees the most frequent names, so its list is not complete either.
		const searched = await call("list_product_events", { host: "busy.test", search: "event", limit: 200 })
		expect(markdown(searched)).toContain("there may be more")
		const few = await call("list_product_events", { host: "collapsed.test", search: "page" })
		expect(markdown(few)).not.toContain("there may be more")
	})
})

describe("query_paths output", () => {
	it("walks the other way with the same settings", async () => {
		const text = markdown(
			await call("query_paths", {
				anchor_json: '{"kind":"event","eventName":"signup_completed"}',
				depth: 2,
				branches: 4,
				include: "pages",
				exclude: ["/"],
			}),
		)
		expect(text).toContain('direction="before" depth=2 branches=4 include="pages" exclude=["/"]')
		expect(text).toContain("The 12 most common of 14 transitions")
	})
})

describe("productEventsFunnel (observability helper)", () => {
	const rows: ReadonlyArray<{ step: number; count: number }> = [
		{ step: 1, count: 100 },
		{ step: 2, count: 40 },
	]
	const compiledSql: string[] = []
	const executor = Context.make(WarehouseExecutor, {
		orgId: Schema.decodeSync(OrgId)("org_test"),
		query: () => Effect.succeed({ data: [] }),
		compiledQuery: <T>(compiled: CH.CompiledQueryInput<T>) => {
			compiledSql.push(compiledQueryOf(compiled).sql)
			// SAFETY: the stub answers every compiled query with funnel rows; the
			// only query these tests compile is the funnel, whose row type is `T`.
			return Effect.succeed(rows as ReadonlyArray<T>)
		},
		compiledQueryFirst: () => Effect.succeedNone,
	})

	it.effect("compiles a definition and returns the executor's rows", () =>
		Effect.gen(function* () {
			const result = yield* productEventsFunnel({
				startTime: "2026-08-10 00:00:00",
				endTime: "2026-08-17 00:00:00",
				steps: [
					{ kind: "page", pagePath: "/pricing" },
					{ kind: "event", eventName: "signup_completed" },
				],
				keyBy: "person",
				windowSeconds: 86400,
			}).pipe(Effect.provide(executor))
			expect(result).toEqual(rows)
			expect(isFunnelRead(compiledSql.at(-1) ?? "")).toBe(true)
		}),
	)

	it.effect("surfaces a builder rejection as ProductEventsFunnelError, not a defect", () =>
		Effect.gen(function* () {
			const exit = yield* Effect.exit(
				productEventsFunnel({
					startTime: "2026-08-10 00:00:00",
					endTime: "2026-08-17 00:00:00",
					steps: [
						{ kind: "event", eventName: "signup_completed" },
						{ kind: "session", dimension: "country", value: "DE" },
					],
					keyBy: "person",
					windowSeconds: 86400,
				}).pipe(Effect.provide(executor)),
			)
			expect(exit._tag).toBe("Failure")
			const failed = yield* Effect.flip(
				productEventsFunnel({
					startTime: "2026-08-10 00:00:00",
					endTime: "2026-08-17 00:00:00",
					steps: [],
					keyBy: "person",
					windowSeconds: 86400,
				}).pipe(Effect.provide(executor)),
			)
			expect(failed).toBeInstanceOf(CH.ProductEventsFunnelError)
			expect(failed).toHaveProperty("reason", "NoSteps")
		}),
	)
})
