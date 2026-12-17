// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/gcp/$service/$name` asks for and when, ported from the Foldkit scene and lab tests, and
// the full statement list, reached by a click (no baseline holds it).
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import { effectUiHtml } from "@maple/views/testing/render"
import { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { gcpMatchStatements, gcpStatements } from "../model/gcp/cloud-sql-signals"
import type { Statement, TraceSide } from "../model/gcp/data"
import { Navigate } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { RefreshGcpInfra } from "../../../queries/gcp-infra"
import { RetryGcpStatementSpans } from "../../../queries/gcp-workload"
import { CompleteWorkloadReloadSpin, WorkloadMessage as Msg, type WorkloadSearch } from "./def"
import { NOW } from "./fixture-data"
import { TopQueries } from "./Sql"
import { WorkloadPageNoDeps } from "./WorkloadPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOW = { startTime: "2026-10-14 14:00:00", endTime: "2026-10-14 15:00:00" }
const SEARCH = { project: "acme-shop-prod", region: "us-central1" }
const INSTANCE = "acme-shop-prod:orders-db"

const row = (queryHash: string, text: string): Statement => ({
	queryHash,
	statement: text,
	calls: 1200,
	executionSeconds: 40,
	lockSeconds: 1,
	ioSeconds: 2,
	rowCount: 1200,
	p50Seconds: 0.01,
	p95Seconds: 0.04,
})

const ROWS = [
	row("a", "UPDATE orders SET status = $1 WHERE id = $2"),
	row("b", "SELECT count(*) FROM orders WHERE created_at > $1"),
]

const TRACE_SIDE: TraceSide = {
	databases: ["orders"],
	services: 1,
	tracedQueries: [
		{
			queryKey: "1449",
			sampleStatement: "UPDATE orders SET status = 'paid' WHERE id = 7",
			sampleService: "checkout-api",
			serviceCount: 1,
			estimatedQueryCount: 1200,
			p95DurationMs: 410,
		},
	],
}

const entered = (service: string, name: string, search: WorkloadSearch = SEARCH) =>
	Effect.gen(function* () {
		const s = yield* Story.make(WorkloadPageNoDeps, {
			service,
			name,
			search,
			context: fixtureNativeContext({ orgId: "org_acme", timeZone: "UTC" }),
			media: DESKTOP_MEDIA,
		})
		s.keepPending("chartRuntime").keepPending("themeColors")
		return s
	})

type Steps = Effect.Success<ReturnType<typeof entered>>

const windowed = (s: Steps) => {
	s.loaded("window", { window: WINDOW, nowMs: NOW, locale: "en-US" })
	return s
}

const argsOf = (s: Pick<Steps, "queryInfo">, name: string): Record<string, unknown> | undefined => {
	const args = Option.getOrUndefined(Arr.findFirst(s.queryInfo, (query) => query.name === name))?.args
	return typeof args === "object" && args !== null ? { ...args } : undefined
}

type QueryName = Parameters<Steps["keepPending"]>[0]

/** Keeps the enabled reads among `names` waiting; a read never asked has no args. */
const keep = (s: Steps, names: ReadonlyArray<QueryName>) =>
	Arr.forEach(names, (name) => {
		if (typeof name === "string" && argsOf(s, name) !== undefined) s.keepPending(name)
	})

const ALL: ReadonlyArray<QueryName> = [
	"timeseries",
	"resource",
	"overview",
	"nodes",
	"sqlInventory",
	"topQueries",
	"traceSide",
	"fleet",
]

/** The pending navigation, resolved: its URL and whether it replaces. */
const navigatedTo = (s: Steps) => {
	const args = Option.getOrUndefined(
		Arr.findFirst(s.pending, (pending) => pending.command.name === Navigate.key),
	)?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args && "isReplace" in args
		? { url: String(args.url), isReplace: args.isReplace === true }
		: undefined
}

describe("google cloud workload", () => {
	it("a Cloud Run service reads its metrics, inventory row and the traced services, no statements", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = windowed(yield* entered("cloudRun", "checkout-api"))
					assert.deepInclude(argsOf(s, "timeseries"), { ...WINDOW, source: "cloudRun" })
					assert.deepInclude(argsOf(s, "resource"), { assetType: "run.googleapis.com/Service" })
					assert.deepInclude(argsOf(s, "overview"), WINDOW)
					assert.isUndefined(argsOf(s, "topQueries"))
					assert.isUndefined(argsOf(s, "nodes"))
					keep(s, ALL)
				}),
			),
		).resolves.toBeUndefined())

	it("a Cloud SQL instance adds its inventory, statements, trace side and the fleet; a GKE container its nodes", () =>
		expect(
			run(
				Effect.gen(function* () {
					const sql = windowed(yield* entered("cloudSql", INSTANCE))
					assert.isDefined(argsOf(sql, "sqlInventory"))
					assert.deepInclude(argsOf(sql, "topQueries"), WINDOW)
					assert.deepInclude(argsOf(sql, "traceSide"), WINDOW)
					assert.deepInclude(argsOf(sql, "fleet"), WINDOW)
					keep(sql, ALL)
					const gke = windowed(yield* entered("gke", "checkout"))
					assert.deepInclude(argsOf(gke, "nodes"), { source: "gkeNodes" })
					keep(gke, ALL)
				}),
			),
		).resolves.toBeUndefined())

	it("an unknown service replaces the URL with the Google Cloud list", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered("nope", "x")
					assert.deepStrictEqual(navigatedTo(s), { url: "/infra/gcp", isReplace: true })
					s.keepPending("window")
				}),
			),
		).resolves.toBeUndefined())

	it("show all toggles the statement list; reset returns to the default window", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered("cloudRun", "checkout-api", { ...SEARCH, timePreset: "1d" })
					s.keepPending("window")
					s.send(Msg.ClickedShowAllQueries())
					assert.isTrue(s.model.showAllQueries)
					s.send(Msg.ClickedShowAllQueries())
					assert.isFalse(s.model.showAllQueries)
					s.send(Msg.ClickedResetTimeRange()).expectExact(Navigate)
					assert.deepStrictEqual(navigatedTo(s), {
						url: "/infra/gcp/cloudRun/checkout-api?project=acme-shop-prod&region=us-central1&timePreset=1h",
						isReplace: false,
					})
				}),
			),
		).resolves.toBeUndefined())

	it("Reload re-reads every Google Cloud read and spins until its version completes", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered("cloudRun", "checkout-api")
					s.keepPending("window")
					s.send(Msg.ClickedReload())
					assert.isTrue(s.model.isReloading)
					s.expectHas(RefreshGcpInfra).resolve(RefreshGcpInfra, Component.noop)
					s.resolve(CompleteWorkloadReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
					s.keepPending("window")
				}),
			),
		).resolves.toBeUndefined())
})

describe("query peek", () => {
	const peeked = (peek: string) =>
		Effect.gen(function* () {
			const s = windowed(yield* entered("cloudSql", INSTANCE, { ...SEARCH, peek }))
			s.loaded("topQueries", ROWS)
			s.loaded("traceSide", TRACE_SIDE)
			keep(s, ["timeseries", "resource", "overview", "sqlInventory", "fleet"])
			return s
		})

	it("a statement click puts its hash in the URL; closing drops it in place", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = windowed(yield* entered("cloudSql", INSTANCE))
					keep(s, ALL)
					s.send(Msg.ClickedStatement({ queryHash: "a" })).expectExact(Navigate)
					assert.strictEqual(
						navigatedTo(s)?.url,
						"/infra/gcp/cloudSql/acme-shop-prod%3Aorders-db?project=acme-shop-prod&region=us-central1&peek=a",
					)
					s.send(Msg.ClosedQueryPeek()).expectExact(Navigate)
					assert.isTrue(navigatedTo(s)?.isReplace)
				}),
			),
		).resolves.toBeUndefined())

	it("a peeked traced statement reads its slowest spans; an untraced or unknown one reads none", () =>
		expect(
			run(
				Effect.gen(function* () {
					const traced = yield* peeked("a")
					assert.deepInclude(argsOf(traced, "statementSpans"), { databases: ["orders"] })
					traced.keepPending("statementSpans")
					const untraced = yield* peeked("b")
					assert.isUndefined(argsOf(untraced, "statementSpans"))
					const gone = yield* peeked("gone")
					assert.isUndefined(argsOf(gone, "statementSpans"))
				}),
			),
		).resolves.toBeUndefined())

	it("retrying failed calls asks for them again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* peeked("a")
					s.keepPending("statementSpans")
					s.send(Msg.ClickedRetryStatementSpans())
						.expectHas(RetryGcpStatementSpans)
						.resolve(RetryGcpStatementSpans, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("dragging across workload charts zooms the URL while preserving project and region", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = windowed(
						yield* entered("cloudRun", "checkout-api", { ...SEARCH, timePreset: "6h" }),
					)
					keep(s, ALL)
					s.send(
						Msg.GotLinkedCursor({
							message: LinkedCursorMessage.SelectedChartRange({
								startMs: Date.UTC(2026, 9, 14, 14, 15),
								endMs: Date.UTC(2026, 9, 14, 14, 45),
							}),
						}),
					).expectExact(Navigate)
					const nav = navigatedTo(s)
					assert.isDefined(nav)
					assert.include(nav.url, "/infra/gcp/cloudRun/checkout-api?")
					assert.include(nav.url, "project=acme-shop-prod")
					assert.include(nav.url, "region=us-central1")
					assert.include(nav.url, "startTime=")
					assert.notInclude(nav.url, "timePreset=6h")
				}),
			),
		).resolves.toBeUndefined())
})

describe("top queries", () => {
	const statements = gcpStatements(
		Arr.makeBy(7, (index) => row(`q${index}`, `SELECT ${index} FROM orders`)),
		[],
	)
	const html = (showAll: boolean) =>
		effectUiHtml((h) =>
			TopQueries(h, {
				read: { isLoaded: true, isWaiting: false, failure: null },
				rows: statements,
				unavailableReason: null,
				traced: gcpMatchStatements(statements, []),
				showAll,
				peekHash: undefined,
				onStatement: () => undefined,
				onShowAll: undefined,
			}),
		)

	it("shows the top five with a Show all, every statement once shown, then Show fewer", async () => {
		const top = await html(false)
		expect(top).toContain("Show all 7")
		expect(top).not.toContain("SELECT 6 FROM orders")
		const all = await html(true)
		expect(all).toContain("Show fewer")
		expect(all).toContain("SELECT 6 FROM orders")
	})
})
