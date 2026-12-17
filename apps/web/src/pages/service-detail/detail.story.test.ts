// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// `/services/$serviceName`, as the Foldkit `services/detail` scene tests drove it: its reads, the
// deploy and endpoint drawers, the tabs, the tables and the URL writes.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Scene, Story } from "effect/ui/testing"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { toLoadFailure } from "@maple/views/data/load-failure"
import {
	DateTime,
	Number as Num,
	Array as Arr,
	Effect,
	Option,
	Schema,
	type Scope,
	String as Str,
} from "effect"
import { assert, describe, expect, it } from "vitest"
import { DeploymentId } from "@maple/primitives"
import { V2SourceMap } from "@maple/domain/http/v2"
import { fleetDeployment } from "../../lab/deployments-fixture"
import { SERVICE_SOURCE_MAPS_LIMIT } from "../../kit/source-maps"
import { downMonitor, httpMonitor } from "../../kit/uptime/test-monitors"
import { DebouncedSearchInput, DebouncedSearchInputProps } from "@maple/views/kit/DebouncedSearchInput"
import { Navigate } from "../../app-requests"
import type { Endpoint, Operation, OverviewData, RuntimeMetrics, ServiceDeploys } from "./data"
import { serviceDetailFixtureProps } from "./fixtures"
import {
	CompleteServiceDetailReloadSpin,
	RefreshServiceDetail,
	RetryServiceDetail,
	ServiceDetailMessage as Msg,
} from "./messages"
import { ServiceDetailPageNoDeps } from "./ServiceDetailPage"
import { initialModel, profileInput, type Search, tabSearch } from "./state"
import { tabOf } from "./derive"
import { MountLinkedZoom } from "@maple/views/kit/charts/LinkedCursor"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const NOW = toEpochMs("2026-10-01T12:00:00.000Z")
const WINDOW = { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" }
const SHA = "f8f3f66ef8f3f66ef8f3f66ef8f3f66ef8f3f66e"

type Results = Readonly<Record<string, unknown>>

const props = (search: Search = {}, extra: Readonly<{ serviceName?: string }> = {}) =>
	serviceDetailFixtureProps("org_acme", { serviceName: extra.serviceName ?? "payment-svc", search })

/** The names of the reads the page asks for now (a `queryMany` with keys counts). */
const enabled = (s: {
	readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }>
}) =>
	Arr.map(
		Arr.filter(
			s.queryInfo,
			(info) => info.args !== undefined && !(Arr.isArray(info.args) && info.args.length === 0),
		),
		(info) => info.name,
	)

/** A read's current args, decoded as `schema`; `undefined` while it is disabled. */
const argsOf = <A>(
	s: { readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }> },
	name: string,
	schema: Schema.Decoder<A>,
): A | undefined =>
	Schema.decodeUnknownSync(Schema.UndefinedOr(schema))(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args,
	)

const Fields = Schema.Record(Schema.String, Schema.Unknown)
const WithInput = Schema.Struct({ input: Fields })
const CommitArgs = Schema.Array(Schema.Struct({ orgId: Schema.String, sha: Schema.String }))
const DetailArgs = Schema.Array(Schema.Struct({ input: Schema.Struct({ spanName: Schema.String }) }))
const SeriesArgs = Schema.Struct({ input: Schema.Struct({ spanNames: Schema.Array(Schema.String) }) })
const NavigateArgs = Schema.Struct({ url: Schema.String, isReplace: Schema.Boolean })

/** Every read with no result given is left pending, so steps run past it. */
const keepRest = <
	S extends {
		readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }>
		keepPending: (name: never) => void
	},
>(
	s: S,
	given: Results,
) => {
	Arr.forEach(enabled(s), (name) => {
		if (!(name in given)) s.keepPending(name as never)
	})
	return s
}

/** The page as a story on `search`, its window resolved and `results` loaded; the rest pending. */
const story = (search: Search = {}, results: Results = {}, extra: Parameters<typeof props>[1] = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(ServiceDetailPageNoDeps, props(search, extra))
		const given = { window: { window: WINDOW, nowMs: NOW }, themeColors: {}, ...results }
		s.given(initialModel, given)
		return keepRest(s, given)
	})

/** The page drawn on `search` with `results`; the chart library left unloaded, so no chart mounts. */
const drawn = (search: Search = {}, results: Results = {}, extra: Parameters<typeof props>[1] = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(ServiceDetailPageNoDeps, props(search, extra))
		const given = { window: { window: WINDOW, nowMs: NOW }, themeColors: {}, ...results }
		s.given(initialModel, given)
		keepRest(s, given)
		// The golden-signal grid's linked cursor, on every Overview that draws it.
		if (tabOf(search, props(search, extra).context) === "overview")
			s.expectMount(MountLinkedZoom({ timeZone: "UTC" }))
		return s
	})

/** The navigations the page asked for, URLs decoded; each is then settled. */
const navigated = <
	S extends Parameters<typeof navigations>[0] & {
		resolve: (target: typeof Navigate, value: typeof Component.noop) => void
	},
>(
	s: S,
) => {
	const asked = navigations(s)
	Arr.forEach(asked, () => {
		s.resolve(Navigate, Component.noop)
	})
	return asked
}

/** The navigations the page asked for, URLs decoded. */
const navigations = (s: {
	readonly pending: ReadonlyArray<{ readonly command: { readonly name: string; readonly args: unknown } }>
}) =>
	Arr.flatMap(s.pending, (pending) =>
		pending.command.name === Navigate.key
			? Option.match(Schema.decodeUnknownOption(NavigateArgs)(pending.command.args), {
					onNone: () => [],
					onSome: (args) => [{ ...args, url: decodeURIComponent(args.url) }],
				})
			: [],
	)

const OVERVIEW: OverviewData = { points: [], releases: [], environments: ["production"] }

/** A deploy `minutesAgo` before NOW: 1% errors before it, `afterRate` in its first half hour. */
const deploy = (commitSha: string, minutesAgo: number, afterRate = 0.01) => ({
	serviceName: "payment-svc",
	environment: "production",
	commitSha,
	firstSeen: DateTime.formatIso(DateTime.makeUnsafe(NOW - minutesAgo * 60_000)),
	afterSpans: 1000,
	afterErrors: Num.round(1000 * afterRate, 0),
	afterP95Ms: 80,
	beforeSpans: 1000,
	beforeErrors: 10,
	beforeP95Ms: 80,
})

const deploys = (rows: ServiceDeploys["deploys"]): ServiceDeploys => ({
	deploys: rows,
	verifyWindowSeconds: 1800,
	readUntil: "2026-10-01 12:00:00",
})

const operation = (spanName: string, errorRate: number): Operation => ({
	spanName,
	spanCount: 10,
	estimatedSpanCount: 10,
	errorCount: 0,
	estimatedErrorCount: 0,
	errorRate,
	avgDurationMs: 5,
	p50DurationMs: 4,
	p95DurationMs: 9,
	sparkline: [],
})

const endpoint = (route: string, estimatedSpanCount = 10): Endpoint => ({
	spanName: `GET ${route}`,
	method: "GET",
	route,
	spanCount: 10,
	estimatedSpanCount,
	errorCount: 0,
	estimatedErrorCount: 0,
	errorRate: 0,
	avgDurationMs: 5,
	p50DurationMs: 4,
	p95DurationMs: 9,
	p99DurationMs: 12,
	httpClassifiedSpanCount: 10,
	httpStatusCount: 10,
	http4xxCount: 0,
	http5xxCount: 0,
	requestBodyBytes: 0,
	requestBodyCount: 0,
})

describe("service detail reads", () => {
	it("entry asks every Overview read for the resolved window", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					const asked = enabled(s)
					Arr.forEach(
						[
							"overview",
							"operations",
							"issues",
							"usage",
							"workloads",
							"runtimes",
							"runtimeMetrics",
							"dependencies",
							"uptime",
							"deploys",
							"sourceMaps",
						],
						(name) => assert.include(asked, name),
					)
					assert.notInclude(asked, "profile")
					assert.notInclude(asked, "endpoints")
					assert.deepPropertyVal(argsOf(s, "runtimeMetrics", Fields), "input", {
						serviceName: "payment-svc",
						startTime: WINDOW.startTime,
						endTime: WINDOW.endTime,
					})
					assert.deepPropertyVal(argsOf(s, "overview", Fields), "input", {
						serviceName: "payment-svc",
						startTime: WINDOW.startTime,
						endTime: WINDOW.endTime,
						environments: undefined,
					})
				}),
			),
		).resolves.toBeUndefined())
})

/** Runs a story's steps; a failure rejects the test. */
const ok = (steps: Effect.Effect<void, unknown, Scope.Scope>) => expect(run(steps)).resolves.toBeUndefined()

const OVERVIEW_ANSWERED = { overview: OVERVIEW, issues: [], operations: [] }

describe("service detail reads, more", () => {
	it("a window change asks the window again with the new preset", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* story()
				s.props((p) => ({ ...p, search: { timePreset: "1h" } })).keepPending("window")
				assert.propertyVal(argsOf(s, "window", Fields), "preset", "1h")
			}),
		))

	it("a zone change asks the window again; a pin change keeps it", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* story({ timePreset: "today" })
				const before = argsOf(s, "window", Fields)
				s.props((p) => ({ ...p, context: { ...p.context, pinnedNamespace: "shop" } }))
				assert.deepStrictEqual(argsOf(s, "window", Fields), before)
				s.props((p) => ({
					...p,
					context: { ...p.context, timeZone: "America/New_York" },
				})).keepPending("window")
				assert.propertyVal(argsOf(s, "window", Fields), "timeZone", "America/New_York")
			}),
		))

	it("loaded deploys resolve each commit once; a deployment reference is not looked up", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* story({}, { deploys: deploys([deploy(SHA, 120), deploy("v1.2.3", 600)]) })
				assert.deepStrictEqual(argsOf(s, "commits", CommitArgs), [{ orgId: "org_acme", sha: SHA }])
				s.send(Msg.ClickedToggleDeploys())
				assert.deepStrictEqual(argsOf(s, "commits", CommitArgs), [{ orgId: "org_acme", sha: SHA }])
			}),
		))

	it("a deploy row opens its drawer by URL; the drawer reads both sides and the commit's other deploys", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* story({}, { deploys: deploys([deploy("v2.0.0", 60, 0.05)]) })
				s.send(Msg.ClickedDeploy({ sha: "v2.0.0", environment: "production" }))
				expect(navigated(s)).toEqual([
					{ url: "/services/payment-svc?deploy=v2.0.0&deployEnv=production", isReplace: false },
				])
				s.props((p) => ({ ...p, search: { deploy: "v2.0.0" } }))
				Arr.forEach(["deployBefore", "deployAfter", "shipped"] as const, (name) => {
					s.keepPending(name)
				})
				const asked = enabled(s)
				Arr.forEach(["deployBefore", "deployAfter", "shipped"], (name) => assert.include(asked, name))
				assert.notDeepEqual(argsOf(s, "deployBefore", WithInput), argsOf(s, "deployAfter", WithInput))
			}),
		))

	it("a commit in two environments opens the environment its row named", () =>
		ok(
			Effect.gen(function* () {
				const rows = [{ ...deploy("v2.0.0", 30, 0.05), environment: "staging" }, deploy("v2.0.0", 60)]
				const s = yield* story(
					{ deploy: "v2.0.0", deployEnv: "production" },
					{ deploys: deploys(rows) },
				)
				assert.deepPropertyVal(argsOf(s, "deployAfter", WithInput)?.input, "environments", [
					"production",
				])
			}),
		))

	it("a deploy the window no longer holds leaves the URL", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* story({ deploy: "gone" }, { deploys: deploys([deploy("v2.0.0", 60)]) })
				assert.notInclude(enabled(s), "deployBefore")
				s.send(Msg.ClearedStaleDrawer({ param: "deploy" }))
				expect(navigated(s)).toEqual([{ url: "/services/payment-svc", isReplace: true }])
			}),
		))

	it("switching tab closes the deploy drawer", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* story({ deploy: "v2.0.0" })
				s.send(Msg.ClickedTab({ tab: "api" }))
				expect(navigated(s)).toEqual([{ url: "/services/payment-svc?tab=api", isReplace: true }])
			}),
		))

	it("a tab click replaces the URL; the API tab then reads its endpoints, KPIs and status codes", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* story()
				s.send(Msg.ClickedTab({ tab: "operations" }))
				expect(navigated(s)).toEqual([
					{ url: "/services/payment-svc?tab=operations", isReplace: true },
				])
				const api = yield* story({ tab: "api" })
				const asked = enabled(api)
				Arr.forEach(["endpoints", "apiOverview", "statusBreakdown"], (name) =>
					assert.include(asked, name),
				)
			}),
		))

	it("the environment switcher scopes the URL, and All environments clears it", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* story()
				s.send(Msg.PickedEnvironment({ value: "production" }))
				expect(navigated(s)).toEqual([
					{ url: '/services/payment-svc?environments=["production"]', isReplace: false },
				])
				const scoped = yield* story({ environments: ["production"] })
				scoped.send(Msg.PickedEnvironment({ value: "all" }))
				expect(navigated(scoped)).toEqual([{ url: "/services/payment-svc", isReplace: false }])
			}),
		))

	it("an operation row drills into its spans in /traces at span level", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* story()
				s.send(Msg.ClickedOperation({ spanName: "GET /charges" }))
				const [opened] = navigated(s)
				assert.isTrue(Str.startsWith("/traces?")(opened?.url ?? ""))
				const params = new URLSearchParams(Str.slice("/traces?".length)(opened?.url ?? ""))
				assert.strictEqual(params.get("spanNames"), '["GET /charges"]')
				assert.strictEqual(params.get("rootOnly"), "false")
			}),
		))

	it("a sort header click sorts by that column, a second click flips it", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* story()
				s.send(Msg.ClickedSort({ table: "operations", key: "errorRate" }))
				assert.deepStrictEqual(s.model.sorts.operations, { key: "errorRate", dir: "desc" })
				s.send(Msg.ClickedSort({ table: "operations", key: "errorRate" }))
				assert.deepStrictEqual(s.model.sorts.operations, { key: "errorRate", dir: "asc" })
				s.send(Msg.ClickedSort({ table: "endpoints", key: "path" }))
				assert.deepStrictEqual(s.model.sorts.endpoints, { key: "path", dir: "asc" })
			}),
		))

	it("Reload re-reads the window unsnapped and every windowed read, with its spinner", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* story()
				s.send(Msg.ClickedReload()).expectExact(RefreshServiceDetail, CompleteServiceDetailReloadSpin)
				assert.propertyVal(argsOf(s, "window", Fields), "refreshVersion", 1)
				assert.isTrue(s.model.isReloading)
				s.resolve(RefreshServiceDetail, Component.noop)
				s.resolve(CompleteServiceDetailReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
				assert.isFalse(s.model.isReloading)
				s.keepPending("window")
			}),
		))

	it("Try again asks the failed read again", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* story({ tab: "operations" })
				s.send(Msg.ClickedRetry({ target: "Operations" })).expectExact(RetryServiceDetail)
				s.resolve(RetryServiceDetail, Component.noop)
				s.send(Msg.ClickedRetry({ target: "Dependencies" })).expectExact(RetryServiceDetail)
				s.resolve(RetryServiceDetail, Component.noop)
			}),
		))

	it("a drag across a chart opens that span as the window, as a push so Back returns", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* story({ timePreset: "24h", tab: "operations" })
				s.send(
					Msg.GotLinkedCursor({
						message: {
							_tag: "SelectedChartRange",
							startMs: toEpochMs("2026-10-01T09:00:00.000Z"),
							endMs: toEpochMs("2026-10-01T09:45:00.000Z"),
						},
					}),
				)
				expect(navigated(s)).toEqual([
					{
						url: "/services/payment-svc?tab=operations&startTime=2026-10-01+09:00:00&endTime=2026-10-01+09:45:00",
						isReplace: false,
					},
				])
			}),
		))
})

describe("service detail Overview", () => {
	const ISSUE_NEW = {
		id: "iss_1",
		title: "deadlock detected",
		severity: "high",
		occurrenceCount: 12,
		firstSeenAt: DateTime.formatIso(DateTime.makeUnsafe(NOW - 50 * 60_000)),
		lastSeenAt: DateTime.formatIso(DateTime.makeUnsafe(NOW - 60_000)),
	}

	it("a deploy whose errors went up leads the page and tags the issue that arrived with it", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn(
					{},
					{
						...OVERVIEW_ANSWERED,
						issues: [ISSUE_NEW],
						deploys: deploys([deploy("v2.0.0", 60, 0.05), deploy("v1.9.0", 300)]),
					},
				)
				s.expect(Locator.text("Errors up since this deploy")).toExist()
				s.expect(Locator.text("in its first 30 minutes", { exact: false })).toExist()
				s.expect(Locator.text("v2.0.0", { exact: false })).toExist()
				s.expect(Locator.text("new since", { exact: false })).toExist()
			}),
		))

	it("an issue older than every deploy in the window carries no tag", () =>
		ok(
			Effect.gen(function* () {
				const old = {
					...ISSUE_NEW,
					id: "iss_old",
					title: "an old timeout",
					firstSeenAt: DateTime.formatIso(DateTime.makeUnsafe(NOW - 3 * 86_400_000)),
				}
				const s = yield* drawn(
					{},
					{ ...OVERVIEW_ANSWERED, issues: [old], deploys: deploys([deploy("v2.0.0", 60, 0.05)]) },
				)
				s.expect(Locator.text("an old timeout")).toExist()
				s.expect(Locator.text("new since", { exact: false })).toBeAbsent()
			}),
		))

	it("no deploys before the overview answers: a neutral line, not the setup hint", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn({}, { deploys: deploys([]) })
				s.expect(Locator.text("No new version appeared in traffic in this window")).toExist()
				s.expect(Locator.text("To identify a revision, spans need", { exact: false })).toBeAbsent()
			}),
		))

	it('a fresh deploy too quiet to compare says so, not "no change"', () =>
		ok(
			Effect.gen(function* () {
				const quiet = { ...deploy("v3.0.0", 10), afterSpans: 12, afterErrors: 0 }
				const s = yield* drawn({}, { deploys: deploys([quiet]) })
				s.expect(Locator.text("Too little traffic to compare yet", { exact: false })).toExist()
				s.expect(Locator.text("No change so far", { exact: false })).toBeAbsent()
			}),
		))

	it("settled clean deploys raise no callout", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn({}, { deploys: deploys([deploy("v1.9.0", 300)]) })
				s.expect(Locator.text("Clean")).toExist()
				s.expect(HtmlLocator.role("status")).toBeAbsent()
			}),
		))

	it("makes every recorded run reachable when more than five deployments match", () =>
		ok(
			Effect.gen(function* () {
				const base = props({}, { serviceName: "fleet-api" })
				const s = yield* HtmlScene.make(ServiceDetailPageNoDeps, {
					...base,
					context: { ...base.context, canReadDeployments: true },
				})
				const runs = Arr.map(Arr.range(1, 7), (i) => ({
					...fleetDeployment(),
					id: DeploymentId.make("0000000" + i + "-0000-4000-8000-000000000000"),
					stack: "run-" + i,
					has_snapshot: i <= 4,
					resource_count: i <= 4 ? 5 : 0,
					edge_count: i <= 4 ? 2 : 0,
					started_at: "2026-10-01T10:00:00Z",
					finished_at: "2026-10-01T10:01:00Z",
				}))
				const given = {
					window: { window: WINDOW, nowMs: NOW },
					themeColors: {},
					overview: OVERVIEW,
					recorded: runs,
				}
				s.given(initialModel, given)
				keepRest(s, given)
				s.expectMount(MountLinkedZoom({ timeZone: "UTC" }))
				s.expect(Locator.and(Locator.tag("summary"), Locator.text("+2 more"))).toExist()
				s.expect(HtmlLocator.role("link", { name: /run-5\/prd/ })).toExist()
				s.expect(HtmlLocator.role("link", { name: /run-7\/prd/ })).toBeAbsent()
				s.expect(HtmlLocator.role("link", { name: /run-7\/prd/, hidden: true })).toExist()
				for (const d of Arr.take(runs, 3))
					s.loaded("snapshots", { orgId: base.context.orgId, id: d.id }, d)
				s.click(HtmlLocator.role("button", { name: "Load 1 more snapshot" }))
				const fourth = runs[3]
				assert.isDefined(fourth)
				s.loaded("snapshots", { orgId: base.context.orgId, id: fourth.id }, fourth)
				s.expect(Locator.text("Cloud Run service · run-4/prd")).toExist()
				s.expect(Locator.text("Load 1 more snapshot")).toBeAbsent()
				s.loaded("recorded", Arr.take(runs, 5))
				s.expect(Locator.text("+2 more")).toBeAbsent()
			}),
		))

	it("distinguishes failed recorded deployments and snapshots from an empty history", () =>
		ok(
			Effect.gen(function* () {
				const base = props({}, { serviceName: "fleet-api" })
				const s = yield* HtmlScene.make(ServiceDetailPageNoDeps, {
					...base,
					context: { ...base.context, canReadDeployments: true },
				})
				const given = { window: { window: WINDOW, nowMs: NOW }, themeColors: {}, overview: OVERVIEW }
				s.given(initialModel, given)
				keepRest(s, given)
				s.expectMount(MountLinkedZoom({ timeZone: "UTC" }))
				s.expect(Locator.text("Loading recorded deployments…")).toExist()
				s.loadFailed("recorded", toLoadFailure("offline"))
				s.expect(Locator.text("Couldn't load recorded deployments. Reload to try again.")).toExist()
				s.loaded("recorded", [])
				s.expect(
					Locator.text("Couldn't load recorded deployments. Reload to try again."),
				).toBeAbsent()
				const d = {
					...fleetDeployment(),
					started_at: "2026-10-01T10:00:00Z",
					finished_at: "2026-10-01T10:01:00Z",
				}
				s.loaded("recorded", [d])
				s.loadFailed("snapshots", { orgId: base.context.orgId, id: d.id }, toLoadFailure("offline"))
				s.expect(
					Locator.text("Couldn't load all deployment resources. Reload to try again."),
				).toExist()
				s.expect(Locator.text("Recorded deploys")).toExist()
				const key = { orgId: base.context.orgId, id: d.id }
				s.loaded("snapshots", key, d)
				s.loadFailed("recorded", toLoadFailure("offline"))
				s.expect(
					Locator.text("Couldn't refresh recorded deployments. Showing previous results."),
				).toExist()
				s.expect(Locator.text("Cloud Run service · fleet/prd")).toExist()
				s.loadFailed("snapshots", key, toLoadFailure("offline"))
				s.expect(
					Locator.text("Couldn't refresh deployment resources. Showing previous results."),
				).toExist()
				s.expect(
					Locator.text("Couldn't load all deployment resources. Reload to try again."),
				).toBeAbsent()
				s.expect(Locator.text("Cloud Run service · fleet/prd")).toExist()
				s.expectMount(MountLinkedZoom({ timeZone: "UTC" }))
			}),
		))

	it("a failed overview replaces the tab with its error and Retry asks again", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn()
				s.loadFailed("overview", toLoadFailure("boom"))
				s.expect(Locator.text("Couldn't load service overview")).toExist()
				s.click(HtmlLocator.role("button", { name: "Try again" })).expectExact(RetryServiceDetail)
				s.resolve(RetryServiceDetail, Component.noop)
			}),
		))

	it("clicking a tab link replaces the history entry", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn()
				s.loadFailed("overview", toLoadFailure("boom"))
				s.click(HtmlLocator.role("link", { name: "Operations" }))
				expect(navigated(s)).toEqual([
					{ url: "/services/payment-svc?tab=operations", isReplace: true },
				])
			}),
		))

	it("counts a version once while keeping each environment check available", () =>
		ok(
			Effect.gen(function* () {
				const rows = Arr.flatMap(Arr.range(1, 5), (i) => [
					deploy("v" + i, i * 60),
					{ ...deploy("v" + i, i * 60 + 15), environment: "staging" },
				])
				const s = yield* drawn({}, { overview: OVERVIEW, deploys: deploys(rows) })
				s.expect(Locator.text("5 versions across 2 environments in this window")).toExist()
				s.click(HtmlLocator.role("button", { name: "Show all 10 checks" }))
				s.expect(HtmlLocator.role("button", { name: "Show fewer" })).toExist()
			}),
		))

	it("more than eight deploys list eight until Show all", () =>
		ok(
			Effect.gen(function* () {
				const rows = Array.from({ length: 10 }, (_, index) =>
					deploy(`v1.0.${index}`, 600 - index * 60),
				)
				const s = yield* drawn({}, { overview: OVERVIEW, deploys: deploys(rows) })
				s.expect(Locator.text("10 versions", { exact: false })).toExist()
				s.expect(Locator.text("v1.0.1")).toBeAbsent()
				s.click(HtmlLocator.role("button", { name: "Show all 10 versions" }))
				s.expect(Locator.text("v1.0.1")).toExist()
				s.expect(HtmlLocator.role("button", { name: "Show fewer" })).toExist()
			}),
		))

	const CLOUD_RUN = {
		serviceName: "payment-svc",
		kind: "cloudRun" as const,
		account: "acme-prod",
		region: "europe-west1",
		cluster: "",
		railwayServiceId: "",
		railwayEnvironmentId: "",
		railwayEnvironmentName: "",
		vercelProjectId: "",
	}

	it("a service on Cloud Run lists it under Runs on, linked to its Google Cloud page", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn({}, { overview: OVERVIEW, runtimes: [CLOUD_RUN], workloads: [] })
				s.expect(Locator.text("Runs on")).toExist()
				s.expect(Locator.text("Cloud Run service")).toExist()
				s.expect(Locator.text("Declared in Alchemy")).toBeAbsent()
				s.expect(
					Locator.and(
						HtmlLocator.role("link", { name: /payment-svc/ }),
						Locator.attr(
							"href",
							"/infra/gcp/cloudRun/payment-svc?project=acme-prod&region=europe-west1",
						),
					),
				).toExist()
				s.expect(Locator.text("Cloud Run service · acme-prod · europe-west1")).toExist()
			}),
		))

	it("a service on no platform has no Runs on section", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn({}, { overview: OVERVIEW, runtimes: [], workloads: [] })
				s.expect(Locator.text("Runs on")).toBeAbsent()
			}),
		))
})

describe("service detail tabs", () => {
	it("the Operations tab sorts by error rate from its header", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn(
					{ tab: "operations" },
					{ operations: [operation("SELECT a", 0), operation("SELECT b", 0.04)] },
				)
				s.click(HtmlLocator.role("button", { name: "Errors" }))
				s.expect(
					Locator.and(
						HtmlLocator.role("columnheader", { name: "Errors" }),
						Locator.attr("aria-sort", "descending"),
					),
				).toExist()
			}),
		))

	it("the Dependencies tab shows a skeleton, not an empty table, until its read answers", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn({ tab: "dependencies" })
				s.expect(Locator.text("No downstream dependencies in this window")).toBeAbsent()
				s.loaded("dependencies", { serviceEdges: [], dbEdges: [], externalEdges: [] })
				s.expect(Locator.text("No downstream dependencies in this window")).toExist()
			}),
		))

	it("a failed dependencies read shows its error instead of an empty table", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn({ tab: "dependencies" })
				s.loadFailed("dependencies", toLoadFailure("boom"))
				s.expect(Locator.text("Couldn't load dependencies")).toExist()
				s.expect(Locator.text("No downstream dependencies in this window")).toBeAbsent()
			}),
		))

	it("a failed dependencies reload keeps the last rows on screen", () =>
		ok(
			Effect.gen(function* () {
				const edge = {
					callCount: 10,
					estimatedCallCount: 10,
					errorCount: 0,
					errorRate: 0,
					avgDurationMs: 2,
					maxDurationMs: 4,
					hasSampling: false,
					samplingWeight: 1,
				}
				const s = yield* drawn({ tab: "dependencies" })
				s.loaded("dependencies", {
					serviceEdges: [{ sourceService: "payment-svc", targetService: "ledger-svc", ...edge }],
					dbEdges: [],
					externalEdges: [],
				})
				s.loadFailed("dependencies", toLoadFailure("boom"))
				s.expect(Locator.text("ledger-svc")).toExist()
				s.expect(Locator.text("Couldn't load dependencies")).toBeAbsent()
			}),
		))

	const DEPENDENCY_EDGE = {
		callCount: 10,
		estimatedCallCount: 10,
		errorCount: 0,
		errorRate: 0,
		avgDurationMs: 2,
		maxDurationMs: 4,
		hasSampling: false,
		samplingWeight: 1,
	}
	const DEPENDENCIES = {
		serviceEdges: [{ sourceService: "payment-svc", targetService: "ledger-svc", ...DEPENDENCY_EDGE }],
		dbEdges: [
			{
				sourceService: "payment-svc",
				dbSystem: "postgresql",
				dbNamespace: "orders",
				p95DurationMs: 3,
				...DEPENDENCY_EDGE,
				callCount: 40,
				estimatedCallCount: 40,
			},
		],
		externalEdges: [],
	}

	it("a service row links to that service over the same window and environments", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn({
					tab: "dependencies",
					timePreset: "6h",
					environments: ["production"],
				})
				s.loaded("dependencies", DEPENDENCIES)
				// The tab, an open drawer and the Profiles filters stay behind.
				s.expect(HtmlLocator.role("link", { name: "ledger-svc" })).toHaveAttribute(
					"href",
					"/services/ledger-svc?environments=%5B%22production%22%5D&timePreset=6h",
				)
				// A database is no page of its own: its row opens the spans behind the edge.
				s.expect(HtmlLocator.role("link", { name: /orders/ })).toBeAbsent()
			}),
		))

	it("a row of any other kind opens the spans behind its edge", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn({ tab: "dependencies" })
				s.loaded("dependencies", DEPENDENCIES)
				s.click(Locator.attr("title", "postgresql · orders"))
				const [asked] = navigated(s)
				assert.include(asked?.url, '/traces?services=["payment-svc"]')
				assert.include(asked?.url, "db.system.name")
				assert.include(asked?.url, "postgresql")
			}),
		))

	it("a service edge shows no p95: its rollup holds an average and a max", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn({ tab: "dependencies" })
				s.loaded("dependencies", DEPENDENCIES)
				// The dash of a service row is a link to that service: a click on it must not go nowhere.
				s.expect(
					Locator.attr("title", "No p95 is stored for this edge. Slowest call: 4.0ms"),
				).toHaveAttribute("href", "/services/ledger-svc")
				s.expect(
					Locator.attr("title", "No p95 is stored for this edge. Slowest call: 4.0ms"),
				).toHaveAttribute("aria-label", "Open ledger-svc")
				// The database edge holds one, and shows it.
				s.expect(Locator.text("0µs")).toBeAbsent()
			}),
		))

	it("the summary names a slowest p95 only when a row holds one", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn({ tab: "dependencies" })
				s.loaded("dependencies", DEPENDENCIES)
				s.expect(Locator.text("Slowest p95")).toExist()
				// A service that calls only services: no edge stores a p95, so there is none to name.
				s.loaded("dependencies", { ...DEPENDENCIES, dbEdges: [] })
				s.expect(Locator.text("Busiest")).toExist()
				s.expect(Locator.text("Slowest p95")).toBeAbsent()
				s.expect(Locator.text("0µs")).toBeAbsent()
			}),
		))

	it("the empty Dependencies tab names the attributes a dependency is read from and links the docs", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn({ tab: "dependencies" })
				s.loaded("dependencies", { serviceEdges: [], dbEdges: [], externalEdges: [] })
				Arr.forEach(
					[
						"peer.service",
						"db.system.name",
						"server.address",
						"rpc.system.name",
						"messaging.system",
					],
					(attribute) => {
						s.expect(Locator.text(attribute)).toExist()
					},
				)
				s.expect(HtmlLocator.role("link", { name: /Read the docs/ })).toHaveAttribute(
					"href",
					"https://maple.dev/docs/concepts/otel-conventions#service-map",
				)
			}),
		))

	it("unrouted paths stay collapsed until Show anyway", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn(
					{ tab: "api" },
					{
						endpoints: [
							endpoint("/users/123456789"),
							endpoint("/users/987654321"),
							endpoint("/health"),
						],
					},
				)
				s.expect(Locator.text("Unrouted paths")).toExist()
				s.click(HtmlLocator.role("button", { name: "Show anyway" }))
				s.expect(HtmlLocator.role("button", { name: "Hide" })).toExist()
			}),
		))

	it("the Rejecting filter hides endpoints that answered every request below 400", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn(
					{ tab: "api" },
					{ endpoints: [endpoint("/a", 30), endpoint("/b", 20), endpoint("/c", 10)] },
				)
				s.expect(Locator.text("/a")).toExist()
				s.click(HtmlLocator.role("button", { name: "Rejecting > 5%" }))
				s.expect(Locator.text("No endpoints match these filters")).toExist()
			}),
		))
})

describe("the API tab's endpoint drawer", () => {
	const ROWS = { endpoints: [endpoint("/a", 30), endpoint("/b", 20), endpoint("/c", 10)] }
	const api = (search: Search = {}) => story({ tab: "api", ...search }, ROWS)

	it("clicking a row puts its endpoint in the URL", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* api()
				s.send(Msg.ClickedEndpoint({ spanName: "GET /b" }))
				expect(navigated(s)).toEqual([
					{ url: "/services/payment-svc?tab=api&endpoint=GET+/b", isReplace: false },
				])
			}),
		))

	it("a peeked endpoint opens the drawer and warms it and both neighbours", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* api({ endpoint: "GET /b" })
				const warmed = argsOf(s, "endpointDetails", DetailArgs) ?? []
				assert.deepStrictEqual(
					Arr.map(warmed, (args) => args.input.spanName),
					["GET /b", "GET /a", "GET /c"],
				)
			}),
		))

	it("an endpoint no row matches keeps the drawer closed", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* api({ endpoint: "GET /gone" })
				assert.notInclude(enabled(s), "endpointDetails")
				// The settled table cannot show it: it leaves the URL instead of lingering.
				s.send(Msg.ClearedStaleDrawer({ param: "endpoint" }))
				expect(navigated(s)).toEqual([{ url: "/services/payment-svc?tab=api", isReplace: true }])
			}),
		))

	it("a step replaces the endpoint with the next row; closing clears it", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* api({ endpoint: "GET /b" })
				s.send(Msg.SteppedEndpoint({ step: 1 }))
				expect(navigated(s)).toEqual([
					{ url: "/services/payment-svc?tab=api&endpoint=GET+/c", isReplace: true },
				])
				s.send(Msg.ClosedEndpoint())
				expect(navigated(s)).toEqual([{ url: "/services/payment-svc?tab=api", isReplace: true }])
			}),
		))

	it("a step past the last row stays put", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* api({ endpoint: "GET /c" })
				s.send(Msg.SteppedEndpoint({ step: 1 }))
				expect(navigated(s)).toEqual([])
			}),
		))

	it("retrying the drawer asks its reads again, the tab's series among them", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* api({ endpoint: "GET /b" })
				s.send(Msg.ClickedRetry({ target: "EndpointPeek" })).expectExact(RetryServiceDetail)
				s.resolve(RetryServiceDetail, Component.noop)
			}),
		))

	it("switching tabs drops the open endpoint from the URL", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* api({ endpoint: "GET /b" })
				s.send(Msg.ClickedTab({ tab: "operations" }))
				expect(navigated(s)).toEqual([
					{ url: "/services/payment-svc?tab=operations", isReplace: true },
				])
			}),
		))

	it("a deep link into the unrouted paths opens that group and the drawer", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* story(
					{ tab: "api", endpoint: "GET /users/123456789" },
					{
						endpoints: [
							endpoint("/users/123456789"),
							endpoint("/users/987654321"),
							endpoint("/health"),
						],
					},
				)
				assert.isTrue(
					Arr.some(s.subscriptions, (key) => Str.includes("service-endpoint-reconcile")(key)),
				)
				s.send(Msg.OpenedPeekedGroup({ kind: "unrouted" }))
				assert.deepStrictEqual(s.model.expandedEndpointGroups, ["unrouted"])
				Arr.forEach(enabled(s), (name) => {
					if (name === "endpointDetails" || name === "peekSeries") s.keepPending(name)
				})
				assert.include(enabled(s), "endpointDetails")
				// Outside the sparkline set, the drawer reads its series alone.
				assert.include(enabled(s), "peekSeries")
				const series = argsOf(s, "endpointSeries", SeriesArgs)
				assert.deepStrictEqual(series?.input.spanNames, ["GET /health"])
			}),
		))
})

describe("service detail, Uptime card", () => {
	const ON = (monitors: ReadonlyArray<ReturnType<typeof httpMonitor>>, grants: ReadonlyArray<string>) =>
		drawn({}, { overview: OVERVIEW, uptime: { monitors, grants } }, { serviceName: "checkout-api" })

	it("a member sees the service's monitors but is not offered a new one", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* ON([downMonitor({ service_name: "checkout-api" })], [])
				s.expect(Locator.text("checked from outside")).toExist()
				s.expect(HtmlLocator.role("link", { name: "Add uptime check for this service" })).toBeAbsent()
			}),
		))

	it("a service no monitor watches shows no Uptime card", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* ON(
					[downMonitor({ service_name: "payments-api" })],
					["uptime_monitors:manage"],
				)
				s.expect(Locator.text("checked from outside")).toBeAbsent()
			}),
		))

	it("a watched service lists its monitor with status and links to add another", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* ON(
					[downMonitor({ service_name: "checkout-api" }), httpMonitor({ service_name: "other" })],
					["uptime_monitors:manage"],
				)
				s.expect(Locator.text("checked from outside")).toExist()
				s.expect(HtmlLocator.role("link", { name: "api.acme.dev/checkout/health" })).toExist()
				s.expect(
					Locator.and(
						HtmlLocator.role("link", { name: "Add uptime check for this service" }),
						Locator.attr("href", "/alerts/uptime/new?serviceName=checkout-api"),
					),
				).toExist()
				s.expect(
					Locator.and(
						HtmlLocator.role("link", { name: "Open in Alerts" }),
						Locator.attr("href", "/alerts/uptime"),
					),
				).toExist()
			}),
		))
})

describe("service detail, Runtime card", () => {
	const ON = (runtimeMetrics: RuntimeMetrics) =>
		drawn({}, { overview: OVERVIEW, runtimeMetrics }, { serviceName: "checkout-api" })
	const points = (...values: ReadonlyArray<number>) =>
		Arr.map(values, (value, index) => ({ bucket: `2026-10-01T11:0${index}:00.000Z`, value }))
	const GO: RuntimeMetrics = {
		runtime: "go",
		version: "1.25.4",
		reports: "charted",
		series: [
			{
				id: "memory",
				label: "Memory used",
				hint: "Memory the Go runtime uses, summed over memory types and instances.",
				unit: "bytes",
				aggregation: "avg",
				metricName: "go.memory.used",
				points: points(50_331_648, 67_108_864),
			},
			{
				id: "goroutines",
				label: "Goroutines",
				hint: "Live goroutines, summed over instances.",
				unit: "count",
				aggregation: "avg",
				metricName: "go.goroutine.count",
				points: points(212, 240),
			},
			{
				id: "gc-pause",
				label: "GC pause (p99)",
				hint: "The 99th percentile of collection pauses in each interval, estimated from the histogram's buckets across instances.",
				unit: "seconds",
				aggregation: "p99",
				metricName: "go.memory.gc.pause.duration",
				points: points(0.0004, 0.0021),
			},
		],
	}
	const TEMPLATE_LINK = HtmlLocator.role("link", { name: "Runtime dashboard" })

	it("a service that reports runtime metrics shows its runtime, three series and the runtime's template", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* ON(GO)
				s.expect(Locator.text("Go 1.25.4")).toExist()
				s.expect(Locator.text("Memory used")).toExist()
				s.expect(Locator.text("64.0 MB")).toExist()
				s.expect(Locator.text("Goroutines")).toExist()
				s.expect(Locator.text("240")).toExist()
				s.expect(Locator.text("GC pause (p99)")).toExist()
				s.expect(Locator.text("2.1ms")).toExist()
				s.expect(Locator.text("highest in this window")).toExist()
				s.expect(Locator.text("longest in this window")).toBeAbsent()
				s.expect(
					Locator.and(
						TEMPLATE_LINK,
						Locator.attr("href", "/dashboards/templates?template=go-runtime"),
					),
				).toExist()
			}),
		))

	it("a service that reports runtime metrics with no point in the window is not told to install them", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* ON({ runtime: "nodejs", version: "22.11.0", reports: "charted", series: [] })
				s.expect(
					Locator.text("checkout-api sends runtime metrics, but none has a point in this window."),
				).toExist()
				s.expect(
					Locator.text("@opentelemetry/instrumentation-runtime-node", { exact: false }),
				).toBeAbsent()
				s.expect(Locator.text("Heap used")).toBeAbsent()
			}),
		))

	it("a service whose runtime metrics are none the card charts is told so, not to install them", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* ON({
					runtime: "nodejs",
					version: "22.11.0",
					reports: "uncharted",
					series: [],
				})
				s.expect(
					Locator.text("checkout-api sends runtime metrics, but none that this card charts."),
				).toExist()
				s.expect(Locator.text("none has a point in this window", { exact: false })).toBeAbsent()
				s.expect(
					Locator.text("@opentelemetry/instrumentation-runtime-node", { exact: false }),
				).toBeAbsent()
			}),
		))

	it("a known runtime that sends no runtime metrics says what would send them, with no empty tiles", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* ON({ runtime: "nodejs", version: "22.11.0", reports: "none", series: [] })
				s.expect(Locator.text("Node.js 22.11.0")).toExist()
				s.expect(
					Locator.text(
						"No runtime metrics from checkout-api in this window. @opentelemetry/instrumentation-runtime-node sends them, and @opentelemetry/auto-instrumentations-node includes it.",
					),
				).toExist()
				s.expect(Locator.text("Heap used")).toBeAbsent()
				s.expect(
					Locator.and(
						TEMPLATE_LINK,
						Locator.attr("href", "/dashboards/templates?template=nodejs-runtime"),
					),
				).toExist()
			}),
		))

	it("a service whose runtime is unknown shows no Runtime card", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* ON(null)
				s.expect(TEMPLATE_LINK).toBeAbsent()
				s.expect(Locator.text("No runtime metrics", { exact: false })).toBeAbsent()
			}),
		))

	it("a failed reload keeps the last read on screen, as the page's other cards do", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* ON(GO)
				const notice = Locator.text("Couldn't refresh runtime metrics. Showing previous results.")
				s.expect(notice).toBeAbsent()
				s.loadFailed("runtimeMetrics", toLoadFailure("boom"))
				s.expect(Locator.text("Go 1.25.4")).toExist()
				s.expect(Locator.text("Goroutines")).toExist()
				s.expect(Locator.text("240")).toExist()
				s.expect(TEMPLATE_LINK).toExist()
				// The kept numbers are marked as the earlier read.
				s.expect(notice).toExist()
			}),
		))

	it("under an environment filter the card says it covers all environments", () =>
		ok(
			Effect.gen(function* () {
				const results = { overview: OVERVIEW, runtimeMetrics: GO }
				const filtered = yield* drawn({ environments: ["production"] }, results, {
					serviceName: "checkout-api",
				})
				filtered.expect(Locator.text("Go 1.25.4 · all environments")).toExist()
				const plain = yield* ON(GO)
				plain.expect(Locator.text("Go 1.25.4")).toExist()
				plain.expect(Locator.text("all environments", { exact: false })).toBeAbsent()
			}),
		))

	it("no card while the first read is out, and none when it fails", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn({}, { overview: OVERVIEW }, { serviceName: "checkout-api" })
				s.expect(TEMPLATE_LINK).toBeAbsent()
				s.loadFailed("runtimeMetrics", toLoadFailure("boom"))
				s.expect(TEMPLATE_LINK).toBeAbsent()
				s.expect(Locator.text("No runtime metrics", { exact: false })).toBeAbsent()
			}),
		))
})

describe("service detail, Source maps card", () => {
	const RELEASE = "9b2f0d1e47c6a3b90f2d8e15c4a7b6d3e09f1c28"
	const OLD = "c41e7a2d9f03b8e61c7a5d2e4f9b0c13a6e8d571"
	const sourceMap = (version: string | null, index: number, hasSources = true): V2SourceMap =>
		Schema.decodeSync(V2SourceMap)({
			object: "source_map",
			id: `6c5e2b1a-1f2e-4d3c-8b7a-${Str.padStart(12, "0")(String(index))}`,
			debug_id: null,
			service: "web",
			version,
			minified_path: `assets/chunk-${index}.js`,
			size_bytes: 1024,
			has_sources_content: hasSources,
			created_at: "2026-10-01T11:00:00.000Z",
			last_used_at: null,
		})
	const commit = (sha: string) => ({
		provider: "github",
		sha,
		message: "ship it",
		authorName: null,
		authorLogin: "dev",
		authorAvatarUrl: null,
		committedAt: NOW,
		repoFullName: "acme/web",
		htmlUrl: `https://github.com/acme/web/commit/${sha}`,
	})
	/** The Overview of `web` with its source maps answered, and the release commit when given. */
	const withMaps = (maps: ReadonlyArray<V2SourceMap>, resolvedSha?: string, hasMore = false) =>
		drawn(
			{},
			{
				overview: OVERVIEW,
				sourceMaps: { maps, hasMore },
				...Option.match(Option.fromUndefinedOr(resolvedSha), {
					onNone: () => undefined,
					onSome: (resolvedSha) => ({
						commits: [
							{ args: { orgId: "org_acme", sha: resolvedSha }, value: commit(resolvedSha) },
						],
					}),
				}),
			},
			{ serviceName: "web" },
		)

	it("a service with no source maps shows no card", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* withMaps([])
				s.expect(Locator.text("stack traces map to your code")).toBeAbsent()
			}),
		))

	it("the newest release's files are counted and its commit and repository link to GitHub", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* withMaps(
					[sourceMap(RELEASE, 1), sourceMap(RELEASE, 2), sourceMap(OLD, 3)],
					RELEASE,
				)
				s.expect(Locator.text("stack traces map to your code")).toExist()
				s.expect(Locator.text("2")).toExist()
				s.expect(Locator.text("Not yet")).toExist()
				s.expect(
					Locator.and(
						HtmlLocator.role("link", { name: "acme/web" }),
						Locator.attr("href", "https://github.com/acme/web"),
					),
				).toExist()
				s.expect(
					Locator.and(
						HtmlLocator.role("link", { name: "9b2f0d1" }),
						Locator.attr("href", `https://github.com/acme/web/commit/${RELEASE}`),
					),
				).toExist()
			}),
		))

	it("without a resolved commit the card shows no repository link", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* withMaps([sourceMap(RELEASE, 1, false)])
				s.expect(Locator.text("stack traces map to your code")).toExist()
				s.expect(HtmlLocator.role("link", { name: "acme/web" })).toBeAbsent()
				s.expect(
					Locator.text(
						"Some maps carry no sources, so their frames show a file and line without code.",
					),
				).toExist()
			}),
		))

	it("the release's commit is requested even when no deploy in the window shipped it", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* story(
					{},
					{ sourceMaps: { maps: [sourceMap(RELEASE, 1)], hasMore: false } },
					{ serviceName: "web" },
				)
				assert.deepStrictEqual(argsOf(s, "commits", CommitArgs), [
					{ orgId: "org_acme", sha: RELEASE },
				])
			}),
		))

	it("a page with more after it counts as more than the page", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* withMaps(
					Array.from({ length: SERVICE_SOURCE_MAPS_LIMIT }, (_, index) =>
						sourceMap(RELEASE, index),
					),
					undefined,
					true,
				)
				s.expect(Locator.text(`${SERVICE_SOURCE_MAPS_LIMIT}+`)).toExist()
			}),
		))

	it("a release of exactly one page, with nothing after it, counts exactly", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* withMaps(
					Array.from({ length: SERVICE_SOURCE_MAPS_LIMIT }, (_, index) =>
						sourceMap(RELEASE, index),
					),
				)
				s.expect(Locator.text(`${SERVICE_SOURCE_MAPS_LIMIT}`)).toExist()
				s.expect(Locator.text(`${SERVICE_SOURCE_MAPS_LIMIT}+`)).toBeAbsent()
			}),
		))

	it("a page mixing releases with more after it marks the newest release's count as possibly incomplete", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* withMaps(
					[
						sourceMap(RELEASE, 0),
						...Array.from({ length: SERVICE_SOURCE_MAPS_LIMIT - 1 }, (_, index) =>
							sourceMap(OLD, index + 1),
						),
					],
					undefined,
					true,
				)
				s.expect(Locator.text("1+")).toExist()
			}),
		))

	it("unversioned uploads show no release and no file count", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* withMaps([sourceMap(null, 1), sourceMap(null, 2)])
				s.expect(Locator.text("None")).toExist()
				s.expect(Locator.text("Files")).toBeAbsent()
			}),
		))
})

describe("service detail, Profiles tab", () => {
	const MS = 1_000_000
	const PROFILE = {
		sampleType: "cpu",
		sampleUnit: "nanoseconds",
		totalValue: 9000 * MS,
		totalStacks: 2,
		// One profiled minute: 9 s of CPU over it is 0.15 cores.
		durationNano: 60 * 1000 * MS,
		truncated: false,
		stacks: [
			{
				frames: ["handleRequest", "rankMatches", "levenshtein"],
				files: ["/app/node_modules/router/index.js", "/app/src/rank.ts", "/app/src/distance.ts"],
				lines: [10, 18, 7],
				value: 6000 * MS,
			},
			{
				frames: ["handleRequest", "priceCart"],
				files: ["/app/node_modules/router/index.js", "/app/src/cart.ts"],
				lines: [10, 29],
				value: 3000 * MS,
			},
		],
		sampleTypes: [
			{ sampleType: "cpu", sampleUnit: "nanoseconds", value: 9000 * MS },
			{ sampleType: "alloc_space", sampleUnit: "bytes", value: 512_000_000 },
		],
		dimensions: { instances: ["i-1", "i-2"], pods: [], threads: ["main", "worker-1"] },
	}
	const CHECKOUT = { serviceName: "checkout-api" }
	const PROFILES_URL = "/services/checkout-api?tab=profiles"

	it("another environment names another profile, which opens whole; the same read keeps the view", () => {
		const key = (search: Search) => profileInput("checkout-api", search, WINDOW)
		expect(key({ tab: "profiles" })).toStrictEqual(key({ tab: "profiles" }))
		expect(key({ tab: "profiles", environments: ["staging"] })).not.toStrictEqual(
			key({ tab: "profiles" }),
		)
	})

	it("reads the service's profile for the window when the tab opens", () =>
		ok(
			Effect.gen(function* () {
				const overview = yield* story({}, {}, CHECKOUT)
				assert.notInclude(enabled(overview), "profile")
				const s = yield* drawn({ tab: "profiles" }, {}, CHECKOUT)
				assert.include(enabled(s), "profile")
				assert.notInclude(enabled(s), "operations")
				s.expect(
					Locator.and(
						HtmlLocator.role("link", { name: "Profiles" }),
						Locator.attr("aria-current", "page"),
					),
				).toExist()
			}),
		))

	it("shows a busy skeleton, and no chart, while the first read is out", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn({ tab: "profiles" }, {}, CHECKOUT)
				s.expect(
					Locator.and(HtmlLocator.label("Loading the profile"), Locator.attr("aria-busy", "true")),
				).toExist()
				s.expect(HtmlLocator.role("table", { name: "Top functions" })).toBeAbsent()
			}),
		))

	it("the read names an environment only when exactly one is selected", () =>
		ok(
			Effect.gen(function* () {
				const inputOf = (s: {
					readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }>
				}) => argsOf(s, "profile", WithInput)?.input
				const every = {
					serviceName: "checkout-api",
					startTime: WINDOW.startTime,
					endTime: WINDOW.endTime,
				}
				assert.deepStrictEqual(inputOf(yield* story({ tab: "profiles" }, {}, CHECKOUT)), every)
				assert.deepStrictEqual(
					inputOf(
						yield* story(
							{ tab: "profiles", environments: ["production", "staging"] },
							{},
							CHECKOUT,
						),
					),
					every,
				)
				assert.deepStrictEqual(
					inputOf(yield* story({ tab: "profiles", environments: ["production"] }, {}, CHECKOUT)),
					{
						...every,
						deploymentEnv: "production",
					},
				)
			}),
		))

	it("a service without profiles is told how to turn profiling on", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn({ tab: "profiles" }, { profile: null }, CHECKOUT)
				s.expect(Locator.text("No profiles in this window")).toExist()
				s.expect(Locator.text("profiling: true")).toExist()
				// The snippet's copy button is the CodeBlock's own component, drawn in its file header.
				s.expect(Locator.text("telemetry.ts")).toExist()
				s.expect(HtmlLocator.role("table", { name: "Top functions" })).toBeAbsent()
			}),
		))

	it("a service with profiles shows the flame chart's totals and its top functions", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn({ tab: "profiles" }, { profile: PROFILE }, CHECKOUT)
				s.expect(HtmlLocator.role("heading", { name: "Profile" })).toExist()
				// The picker names the sample type on screen with its unit.
				s.expect(Locator.text("cpu (nanoseconds)")).toExist()
				s.expect(Locator.text("9.00s on CPU, 0.15 cores on average, 2 distinct stacks")).toExist()
				s.expect(HtmlLocator.role("table", { name: "Top functions" })).toExist()
				s.expect(Locator.text("levenshtein")).toExist()
				s.expect(Locator.text("priceCart")).toExist()
				s.expect(Locator.text("No profiles in this window")).toBeAbsent()
			}),
		))

	it("picking a sample type puts it in the URL, and the URL's type and filters go into the read", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* story({ tab: "profiles" }, { profile: PROFILE }, CHECKOUT)
				s.send(Msg.PickedProfileType({ sampleType: "alloc_space", sampleUnit: "bytes" }))
				expect(navigated(s)).toEqual([
					{ url: `${PROFILES_URL}&profileType=alloc_space&profileUnit=bytes`, isReplace: true },
				])
				const filtered = yield* story(
					{
						tab: "profiles",
						profileType: "alloc_space",
						profileUnit: "bytes",
						profileInstance: "i-2",
						profilePod: "api-7d9f",
						profileThread: "worker-1",
						profileAttr: "host.name = node-3",
					},
					{},
					CHECKOUT,
				)
				assert.deepStrictEqual(argsOf(filtered, "profile", WithInput)?.input, {
					serviceName: "checkout-api",
					startTime: WINDOW.startTime,
					endTime: WINDOW.endTime,
					sampleType: "alloc_space",
					sampleUnit: "bytes",
					serviceInstanceId: "i-2",
					attributes: [
						{ key: "k8s.pod.name", value: "api-7d9f" },
						{ key: "thread.name", value: "worker-1" },
						{ key: "host.name", value: "node-3" },
					],
				})
			}),
		))

	it("offers a filter for each dimension the window reported, and each pick goes to the URL", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn({ tab: "profiles" }, { profile: PROFILE }, CHECKOUT)
				s.expect(HtmlLocator.label("Instance")).toExist()
				s.expect(HtmlLocator.label("Thread")).toExist()
				// No pod reported in this window: no pod filter.
				s.expect(HtmlLocator.label("Pod")).toBeAbsent()
				// The attribute box is its own component: the page hands it the URL's pair.
				const box = Scene.children(s.view, DebouncedSearchInput)[0]
				expect(Schema.decodeUnknownSync(DebouncedSearchInputProps)(box?.props)).toMatchObject({
					value: "",
					placeholder: "attribute=value",
				})
				s.expect(HtmlLocator.role("button", { name: "Clear filters" })).toBeAbsent()
			}),
		))

	it("each filter pick goes to the URL, the attribute box as typed", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* story({ tab: "profiles" }, { profile: PROFILE }, CHECKOUT)
				s.send(Msg.PickedProfileFilter({ dimension: "thread", value: "worker-1" }))
				expect(navigated(s)).toEqual([
					{ url: `${PROFILES_URL}&profileThread=worker-1`, isReplace: true },
				])
				s.send(Msg.ChangedProfileAttribute({ value: "host.name" }))
				expect(navigated(s)).toEqual([
					{ url: `${PROFILES_URL}&profileAttr=host.name`, isReplace: true },
				])
				s.send(Msg.ChangedProfileAttribute({ value: "host.name=node-3" }))
				expect(navigated(s)).toEqual([
					{ url: `${PROFILES_URL}&profileAttr=host.name=node-3`, isReplace: true },
				])
			}),
		))

	it("the attribute box is re-keyed by a URL change it did not make, never by its own echo", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* story({ tab: "profiles" }, { profile: PROFILE }, CHECKOUT)
				s.send(Msg.ChangedProfileAttribute({ value: "host.name=node-3" }))
				expect(navigated(s)).toHaveLength(1)
				s.send(Msg.ReadProfileAttribute({ value: "host.name=node-3" }))
				assert.strictEqual(s.model.profileFilterResets, 0)
				// Back to an earlier entry: the URL holds a text the box did not send.
				s.send(Msg.ReadProfileAttribute({ value: "host.name=node-1" }))
				assert.strictEqual(s.model.profileFilterResets, 1)
				s.send(Msg.ClickedClearProfileFilters())
				expect(navigated(s)).toHaveLength(1)
				s.send(Msg.ReadProfileAttribute({ value: "" }))
				assert.strictEqual(s.model.profileFilterResets, 2)
			}),
		))

	it("a half-typed or over-long filter in the URL narrows nothing, and can still be cleared", () =>
		ok(
			Effect.gen(function* () {
				const search = {
					tab: "profiles",
					profileAttr: "host.name=",
					profileInstance: Str.repeat(600)("i"),
				}
				const s = yield* story(search, { profile: PROFILE }, CHECKOUT)
				assert.deepStrictEqual(argsOf(s, "profile", WithInput)?.input, {
					serviceName: "checkout-api",
					startTime: WINDOW.startTime,
					endTime: WINDOW.endTime,
				})
				const view = yield* drawn(search, { profile: PROFILE }, CHECKOUT)
				view.expect(HtmlLocator.role("button", { name: "Clear filters" })).toExist()
				view.expect(HtmlLocator.role("table", { name: "Top functions" })).toExist()
			}),
		))

	it("filters that match nothing keep the controls and offer to clear them", () =>
		ok(
			Effect.gen(function* () {
				const search = { tab: "profiles", profileThread: "worker-1", profileType: "cpu" }
				const none = { ...PROFILE, totalValue: 0, totalStacks: 0, durationNano: 0, stacks: [] }
				const s = yield* drawn(search, { profile: none }, CHECKOUT)
				s.expect(Locator.text("No samples match these filters")).toExist()
				s.expect(HtmlLocator.label("Thread")).toExist()
				s.expect(Locator.text("0 distinct stacks", { exact: false })).toBeAbsent()
				s.expect(HtmlLocator.role("table", { name: "Top functions" })).toBeAbsent()
				s.expect(Locator.text("profiling: true")).toBeAbsent()
				s.expect(HtmlLocator.role("button", { name: "Clear filters" })).toExist()
				const sent = yield* story(search, { profile: none }, CHECKOUT)
				sent.send(Msg.ClickedClearProfileFilters())
				// The sample type is not a filter: it stays.
				expect(navigated(sent)).toEqual([{ url: `${PROFILES_URL}&profileType=cpu`, isReplace: true }])
			}),
		))

	it("a click on the Profiles tab while on it keeps its sample type and filters", () =>
		ok(
			Effect.gen(function* () {
				const search = { tab: "profiles", profileType: "wall", profileThread: "main" }
				const s = yield* story(search, {}, CHECKOUT)
				s.send(Msg.ClickedTab({ tab: "profiles" }))
				expect(navigated(s)).toEqual([
					{ url: `${PROFILES_URL}&profileType=wall&profileThread=main`, isReplace: true },
				])
			}),
		))

	it("leaving the tab takes its sample type and filters out of the URL", () => {
		expect(
			tabSearch(
				{ tab: "profiles", profileType: "wall", profileThread: "main", timePreset: "1h" },
				"api",
			),
		).toStrictEqual({
			tab: "api",
			timePreset: "1h",
			endpoint: undefined,
			deploy: undefined,
			deployEnv: undefined,
			profileType: undefined,
			profileUnit: undefined,
			profileInstance: undefined,
			profilePod: undefined,
			profileThread: undefined,
			profileAttr: undefined,
		})
	})

	it.each([
		["not_on_plan", "Continuous profiling is not on your plan", "View plans"],
		["used_up", "The profile allowance is used up", "Manage plan"],
	] as const)(
		"a plan that refuses profiles (%s) says so and links to billing, not to setup",
		(access, title, action) =>
			ok(
				Effect.gen(function* () {
					const s = yield* drawn({ tab: "profiles" }, { profile: null }, CHECKOUT)
					s.props((p) => ({ ...p, context: { ...p.context, profilesAccess: access } }))
					s.expect(Locator.text(title)).toExist()
					s.expect(HtmlLocator.role("link", { name: action })).toHaveAttribute(
						"href",
						"/settings/billing",
					)
					s.expect(Locator.text("telemetry.ts")).toBeAbsent()
				}),
			),
	)

	it("a plan that includes profiling says nothing arrived, and shows the setting", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn({ tab: "profiles" }, { profile: null }, CHECKOUT)
				s.props((p) => ({ ...p, context: { ...p.context, profilesAccess: "allowed" } }))
				s.expect(Locator.text("Your plan includes continuous profiling", { exact: false })).toExist()
				s.expect(Locator.text("telemetry.ts")).toExist()
			}),
		))

	it("a failed read offers Try again, which asks for the profile again", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn({ tab: "profiles" }, {}, CHECKOUT)
				s.loadFailed("profile", toLoadFailure("boom"))
				s.expect(Locator.text("Couldn't load the profile")).toExist()
				s.click(HtmlLocator.role("button", { name: "Try again" })).expectExact(RetryServiceDetail)
				s.resolve(RetryServiceDetail, Component.noop)
			}),
		))
})
