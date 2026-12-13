// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/vercel` draws and asks for, ported from the Foldkit page's scene tests.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, type Steps, Story } from "effect/ui/testing"
import { VercelIntegrationStatus, VercelProjectStatus } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { DateTime, Array as Arr, Effect, Option, type Scope, String as Str } from "effect"
import { assert, describe, expect, it, vi } from "vitest"
import {
	VERCEL_AI_GATEWAY,
	VERCEL_ALL_DRAINS_STATUS,
	VERCEL_BUCKETS,
	VERCEL_LATENCY_BUCKETS,
	VERCEL_PROJECTS,
	VERCEL_SPEED_INSIGHTS,
	VERCEL_STATUS,
	VERCEL_TEAM_DEPLOYMENTS,
	VERCEL_TRACES_ONLY_PROJECTS,
	VERCEL_TRACES_ONLY_STATUS,
	VERCEL_WEB_ANALYTICS,
} from "../../../lab/vercel-infra-fixtures"
import { Navigate } from "../../../app-requests"
import { RefreshVercel, RetryVercel } from "../../../queries/vercel"
import { componentHtml } from "@maple/views/testing/render"
import { orgId, type VercelAnswers, type VercelSearch } from "./fixture-data"
import { vercelListFixtureLayer, vercelListFixtureProps } from "./fixtures"
import { CompleteVercelReloadSpin, VercelListMessage as Msg, VercelListPageNoDeps } from "./VercelListPage"

// The lab's Vercel fixtures read the clock when loaded: pin it first.
vi.hoisted(() => {
	vi.useFakeTimers({ toFake: ["Date"] })
	vi.setSystemTime(Date.UTC(2026, 9, 1, 12))
})

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

// The fixtures are relative to the clock: the window covers their 24 hours of buckets.
const BUCKET_MS = 15 * 60_000
const warehouseTime = (ms: number) =>
	Str.replace("T", " ")(Str.slice(0, 19)(DateTime.formatIso(DateTime.makeUnsafe(ms))))
const firstBucketMs = Date.parse(VERCEL_BUCKETS[0]?.bucket ?? "")
const NOW = Date.parse(VERCEL_BUCKETS[VERCEL_BUCKETS.length - 1]?.bucket ?? "") + BUCKET_MS
const WINDOW = { startTime: warehouseTime(firstBucketMs), endTime: warehouseTime(NOW) }
const LATER = {
	startTime: warehouseTime(firstBucketMs + 5 * 60_000),
	endTime: warehouseTime(NOW + 5 * 60_000),
}
const windowOf = (window: typeof WINDOW) => ({ window, nowMs: NOW, locale: "en-US" })

type Info = { readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }> }

/** A query's args for the current Model and props; `undefined` while it is disabled. */
const argsOf = (s: Info, name: string) =>
	Option.getOrUndefined(
		Option.map(
			Arr.findFirst(s.queryInfo, (info) => info.name === name),
			(info) => info.args,
		),
	)

const READS = [
	"projects",
	"buckets",
	"latency",
	"aiGateway",
	"deployments",
	"speedInsights",
	"webAnalytics",
] as const

/** The reads the status lets the page make. */
const enabledReads = (s: Info) => Arr.filter(READS, (name) => argsOf(s, name) !== undefined)

type Options = Readonly<{
	search?: VercelSearch
	projects?: typeof VERCEL_PROJECTS
	/** The chart runtime and theme answered, so the strips draw. */
	charts?: boolean
	/** Reads answered with a failure instead. */
	failing?: ReadonlyArray<(typeof READS)[number]>
}>

const makeStory = (search: VercelSearch) =>
	Story.make(VercelListPageNoDeps, vercelListFixtureProps(orgId, { search }))
const makeScene = (search: VercelSearch) =>
	HtmlScene.make(VercelListPageNoDeps, vercelListFixtureProps(orgId, { search }))

const answer = <S extends Steps.Steps<typeof VercelListPageNoDeps>>(
	s: S,
	status: VercelIntegrationStatus,
	options: Options,
) => {
	s.loaded("window", windowOf(WINDOW))
	s.loaded("status", status)
	if (options.charts === true) {
		s.loaded("chartRuntime", {})
		s.loaded("themeColors", {})
	} else {
		s.keepPending("chartRuntime")
		s.keepPending("themeColors")
	}
	const reads = enabledReads(s)
	Arr.forEach(reads, (name) => {
		if (options.failing?.includes(name) === true) s.loadFailed(name, toLoadFailure("boom"))
	})
	const ok = (name: (typeof READS)[number]) =>
		reads.includes(name) && options.failing?.includes(name) !== true
	if (ok("projects")) s.loaded("projects", options.projects ?? VERCEL_PROJECTS)
	if (ok("buckets")) s.loaded("buckets", VERCEL_BUCKETS)
	if (ok("latency")) s.loaded("latency", VERCEL_LATENCY_BUCKETS)
	if (ok("aiGateway")) s.loaded("aiGateway", VERCEL_AI_GATEWAY)
	if (ok("deployments")) s.loaded("deployments", VERCEL_TEAM_DEPLOYMENTS)
	if (ok("speedInsights")) s.loaded("speedInsights", VERCEL_SPEED_INSIGHTS)
	if (ok("webAnalytics")) s.loaded("webAnalytics", VERCEL_WEB_ANALYTICS)
	return s
}

/** The page drawn on a status and its reads' answers. */
const drawn = (status: VercelIntegrationStatus, options: Options = {}) =>
	Effect.map(makeScene(options.search ?? {}), (s) => answer(s, status, options))

/** The page's Model steps on the same answers. */
const listed = (status: VercelIntegrationStatus, options: Options = {}) =>
	Effect.map(makeStory(options.search ?? {}), (s) => answer(s, status, options))

/** The reads a status starts, the window resolved. */
const readsFor = (status: VercelIntegrationStatus) =>
	Effect.gen(function* () {
		const s = yield* Story.make(VercelListPageNoDeps, vercelListFixtureProps(orgId, {}))
		s.loaded("window", windowOf(WINDOW))
		s.loaded("status", status)
		const reads = enabledReads(s)
		s.keepPending("chartRuntime").keepPending("themeColors")
		Arr.forEach(reads, (name) => s.keepPending(name))
		return reads
	})

/** The pending navigation's URL, resolved. */
const navigatedTo = (s: Effect.Success<ReturnType<typeof listed>>): string => {
	const args = Option.getOrUndefined(
		Arr.findFirst(s.pending, (pending) => pending.command.name === Navigate.key),
	)?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
}

/** The pending retry's slots, resolved. */
const retried = (s: Effect.Success<ReturnType<typeof listed>>): string => {
	const args = Option.getOrUndefined(
		Arr.findFirst(s.pending, (pending) => pending.command.name === RetryVercel.key),
	)?.command.args
	s.resolve(RetryVercel, Component.noop)
	return typeof args === "object" && args !== null && "slots" in args ? String(args.slots) : ""
}

const inTable = (locator: Locator.Locator) =>
	Locator.inside(Locator.attr("aria-label", "Vercel projects"), locator)

const notConnected = new VercelIntegrationStatus({
	...VERCEL_STATUS,
	connected: false,
	team: null,
	projects: [],
})

describe("vercel list", () => {
	it("reads the status and the window on entry; the warehouse reads wait for a connected status", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(VercelListPageNoDeps, vercelListFixtureProps(orgId, {}))
					assert.deepStrictEqual(argsOf(s, "status"), { orgId: "org_acme" })
					s.loaded("window", windowOf(WINDOW))
					assert.deepStrictEqual(enabledReads(s), [])
					s.keepPending("status").keepPending("chartRuntime").keepPending("themeColors")
					const reads = yield* readsFor(VERCEL_STATUS)
					assert.includeMembers(
						[...reads],
						["projects", "buckets", "latency", "aiGateway", "deployments"],
					)
				}),
			),
		).resolves.toBeUndefined())

	it("never reads a drain that is off", () =>
		expect(
			run(
				Effect.gen(function* () {
					const defaults = yield* readsFor(VERCEL_STATUS)
					assert.notInclude(defaults, "speedInsights")
					assert.notInclude(defaults, "webAnalytics")
					assert.notInclude(yield* readsFor(VERCEL_TRACES_ONLY_STATUS), "buckets")
					assert.notInclude(
						yield* readsFor(
							new VercelIntegrationStatus({ ...VERCEL_STATUS, tracesEnabled: false }),
						),
						"latency",
					)
					assert.includeMembers(
						[...(yield* readsFor(VERCEL_ALL_DRAINS_STATUS))],
						["speedInsights", "webAnalytics"],
					)
				}),
			),
		).resolves.toBeUndefined())

	it("lists problems first: erroring, then a failed deploy, then the busiest", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(VERCEL_STATUS)
					s.expect(HtmlLocator.role("heading", { name: "Vercel" })).toExist()
					const hrefs = Arr.map(
						s.all(inTable(HtmlLocator.role("link"))),
						(link) => link.attrs?.href,
					)
					assert.deepStrictEqual(hrefs, [
						"/infra/vercel/prj_api",
						"/infra/vercel/prj_admin",
						"/infra/vercel/prj_storefront",
						"/infra/vercel/prj_docs",
					])
					s.expect(Locator.text("1 project not forwarded · marketing-legacy")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("counts a slow project as slow in the band, not as healthy", () =>
		expect(
			run(
				Effect.gen(function* () {
					const slowDocs = Arr.map(VERCEL_PROJECTS, (project) =>
						project.projectId === "prj_docs" ? { ...project, p95DurationMs: 1_500 } : project,
					)
					const s = yield* drawn(VERCEL_STATUS, { projects: slowDocs })
					s.expect(Locator.text("1 healthy · 1 slow · 1 build failing · 1 erroring")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("filters the table to a fleet band cell's projects, and pressing it again leaves the filter", () =>
		expect(
			run(
				Effect.gen(function* () {
					const erroring = yield* drawn(VERCEL_STATUS, { search: { scope: "erroring" } })
					erroring.expect(inTable(HtmlLocator.role("link", { name: /api/ }))).toExist()
					erroring.expect(inTable(HtmlLocator.role("link", { name: /storefront/ }))).toBeAbsent()
					erroring.expect(Locator.text("1 of 4 projects")).toExist()
					const failed = yield* drawn(VERCEL_STATUS, { search: { scope: "failedDeploys" } })
					failed.expect(inTable(HtmlLocator.role("link", { name: /admin/ }))).toExist()
					failed.expect(inTable(HtmlLocator.role("link", { name: /api/ }))).toBeAbsent()
					const s = yield* listed(VERCEL_STATUS)
					s.send(Msg.ClickedScope({ scope: "erroring" }))
					assert.strictEqual(navigatedTo(s), "/infra/vercel?scope=erroring")
					const scoped = yield* listed(VERCEL_STATUS, { search: { scope: "erroring", q: "api" } })
					scoped.send(Msg.ClickedClearFilters())
					assert.strictEqual(navigatedTo(scoped), "/infra/vercel")
				}),
			),
		).resolves.toBeUndefined())

	// Drawn on the server, as the parity test does: the strips' chart Mounts don't run there.
	it("draws the strips the drains feed: request strips with logs, function p95 with traces", async () => {
		const html = (answers: VercelAnswers) =>
			componentHtml(
				VercelListPageNoDeps,
				vercelListFixtureProps(orgId, answers),
				vercelListFixtureLayer(answers),
			)
		const loaded = (status: VercelIntegrationStatus, projects = VERCEL_PROJECTS): VercelAnswers => ({
			status: { ok: status },
			projects: { ok: projects },
			buckets: { ok: VERCEL_BUCKETS },
			latency: { ok: VERCEL_LATENCY_BUCKETS },
			chartEnv: true,
		})
		const both = await html(loaded(VERCEL_STATUS))
		expect(both).toContain("5xx rate")
		expect(both).toContain("Cache hit")
		expect(both).toContain("Function p95")
		const logs = await html(
			loaded(new VercelIntegrationStatus({ ...VERCEL_STATUS, tracesEnabled: false })),
		)
		expect(logs).toContain("5xx rate")
		expect(logs).not.toContain("Function p95")
		const traces = await html(loaded(VERCEL_TRACES_ONLY_STATUS, VERCEL_TRACES_ONLY_PROJECTS))
		expect(traces).toContain("Function p95")
		expect(traces).not.toContain("5xx rate")
	})

	it("flags the deploy before the 5xx spike in the rail, and says why a build failed", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(VERCEL_STATUS)
					s.expect(Locator.text("Deploys in this window")).toExist()
					s.expect(Locator.text("5xx after deploy")).toExist()
					s.expect(Locator.text('build error · Command "vite build" exited with 1')).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("shows AI Gateway spend by model, and says which real-user drains are off", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(VERCEL_STATUS)
					s.expect(Locator.text(VERCEL_AI_GATEWAY.models[0]?.model ?? "")).toExist()
					s.expect(Locator.text("Speed Insights is off")).toExist()
					s.expect(Locator.text("Web Analytics is off")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("shows Web Vitals and page views with every drain on", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(VERCEL_ALL_DRAINS_STATUS)
					s.expect(Locator.text("needs work")).toExist()
					s.expect(Locator.text("184.2K")).toExist()
					s.expect(Locator.text("Speed Insights is off")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("links the rail to the Security audit log with the audit drain on, and drops it when off", () =>
		expect(
			run(
				Effect.gen(function* () {
					const on = yield* drawn(VERCEL_ALL_DRAINS_STATUS)
					on.expect(Locator.text("Team activity")).toExist()
					on.expect(
						Locator.text("Audit events from this team are in the Security audit log."),
					).toExist()
					on.expect(HtmlLocator.role("link", { name: "Open the audit log" })).toHaveAttribute(
						"href",
						"/security/audit-log?provider=vercel",
					)
					const off = yield* drawn(VERCEL_STATUS)
					off.expect(Locator.text("Team activity")).toBeAbsent()
					off.expect(HtmlLocator.role("link", { name: "Open the audit log" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("lands a retired projects link on the one overview", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(VERCEL_STATUS, { search: { view: "projects" } })
					s.expect(Locator.text("Projects in scope")).toExist()
					s.expect(inTable(HtmlLocator.role("link", { name: /storefront/ }))).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("never reads the warehouse for a team that isn't connected, and offers to connect", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(notConnected)
					assert.deepStrictEqual(enabledReads(s), [])
					s.expect(HtmlLocator.role("link", { name: "Connect Vercel" })).toHaveAttribute(
						"href",
						"/integrations?integration=vercel",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("says why a traces-only connection reads zero requests, and what an empty window waits for", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(VERCEL_TRACES_ONLY_STATUS, {
						projects: VERCEL_TRACES_ONLY_PROJECTS,
					})
					s.expect(Locator.text("Only traces are forwarded")).toExist()
					s.expect(HtmlLocator.role("link", { name: "Forward logs" })).toExist()
					const quiet = new VercelIntegrationStatus({
						...VERCEL_TRACES_ONLY_STATUS,
						projects: Arr.map(
							VERCEL_STATUS.projects,
							(project) => new VercelProjectStatus({ ...project, forwarded: false }),
						),
					})
					const empty = yield* drawn(quiet, { projects: [] })
					empty.expect(Locator.text("No deployment traces in this window")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("says a projects read failed, and Try again asks again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const drawnFailed = yield* drawn(VERCEL_STATUS, { failing: ["projects"] })
					drawnFailed.expect(Locator.text("Couldn't load Vercel projects")).toExist()
					const s = yield* listed(VERCEL_STATUS, { failing: ["projects"] })
					s.send(Msg.ClickedRetry({ slot: "projects" }))
					assert.strictEqual(retried(s), "projects")
				}),
			),
		).resolves.toBeUndefined())

	it("keeps the overview when the AI Gateway read fails, and says so in its panel", () =>
		expect(
			run(
				Effect.gen(function* () {
					const drawnFailed = yield* drawn(VERCEL_STATUS, { failing: ["aiGateway"] })
					drawnFailed.expect(Locator.text("Couldn't load AI Gateway usage")).toExist()
					drawnFailed.expect(inTable(HtmlLocator.role("link", { name: /storefront/ }))).toExist()
					const s = yield* listed(VERCEL_STATUS, { failing: ["aiGateway"] })
					s.send(Msg.ClickedRetry({ slot: "aiGateway" }))
					assert.strictEqual(retried(s), "aiGateway")
				}),
			),
		).resolves.toBeUndefined())

	it("reads the projects for the window it resolved last", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed(VERCEL_STATUS)
					s.loaded("window", windowOf(LATER))
					assert.deepStrictEqual(argsOf(s, "projects"), { orgId: "org_acme", ...LATER })
					// The team's deployments don't follow the window.
					Arr.forEach(
						Arr.filter(enabledReads(s), (name) => name !== "deployments"),
						(name) => s.keepPending(name),
					)
				}),
			),
		).resolves.toBeUndefined())

	it("reloads: the window re-reads, the Vercel reads are invalidated, and the spin ends", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed(VERCEL_STATUS)
					s.send(Msg.ClickedReload())
					assert.strictEqual(s.model.refreshVersion, 1)
					s.expectHas(RefreshVercel).resolve(RefreshVercel, Component.noop)
					s.resolve(CompleteVercelReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
					s.keepPending("window")
				}),
			),
		).resolves.toBeUndefined())

	it("polls an empty page for the drains' first deliveries", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed(VERCEL_STATUS, { projects: [] })
					assert.include(s.subscriptions, "vercel-empty-refresh:true")
					s.send(Msg.TickedEmptyRefresh())
					assert.strictEqual(retried(s), "projects,buckets,latency")
				}),
			),
		).resolves.toBeUndefined())
})
