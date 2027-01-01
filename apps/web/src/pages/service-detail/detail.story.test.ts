// `/services/$serviceName`, as the Foldkit `services/detail` scene tests drove it: its reads, the
// deploy and endpoint drawers, the tabs, the tables and the URL writes.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Scene, Story } from "effect/ui/testing"
import { toEpochMs } from "@maple/ui/lib/time-format"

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

import { Navigate } from "../../app-requests"
import { AppRoute, hrefOf } from "../../route"
import { TimeRangePicker, TimeRangePickerProps } from "../../kit/TimeRangePicker"
import type {
	Endpoint,
	EndpointDetail,
	Operation,
	OverviewData,
	RuntimeMetrics,
	ServiceDeploys,
} from "./data"
import { MountEndpointPeekKeys } from "./EndpointPeek"
import { serviceDetailFixtureProps } from "./fixtures"
import { ServiceDetailMessage as Msg } from "./messages"
import { ServiceDetailPageNoDeps } from "./ServiceDetailPage"
import { initialModel, type Search, serviceIssuesHref } from "./state"
import { tabOf } from "./derive"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { MountLinkedZoom } from "@maple/views/kit/charts/LinkedCursor"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const NOW = toEpochMs("2026-10-01T12:00:00.000Z")
const WINDOW = { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" }
const SHA = "f8f3f66ef8f3f66ef8f3f66ef8f3f66ef8f3f66e"

type Results = Readonly<Record<string, unknown>>

const props = (search: Search = {}, extra: Readonly<{ serviceName?: string; timeZone?: string }> = {}) => {
	const base = serviceDetailFixtureProps("org_acme", {
		serviceName: extra.serviceName ?? "payment-svc",
		search,
	})
	return extra.timeZone === undefined
		? base
		: { ...base, context: { ...base.context, timeZone: extra.timeZone } }
}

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
			s.expectMount(MountLinkedZoom({ timeZone: extra.timeZone ?? "UTC" }))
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

/** Runs a story's steps; a failure rejects the test. */
const ok = (steps: Effect.Effect<void, unknown, Scope.Scope>) => expect(run(steps)).resolves.toBeUndefined()

const OVERVIEW_ANSWERED = { overview: OVERVIEW, issues: [], operations: [] }

it("service detail reads, more", async () => {
	// loaded deploys resolve each commit once; a deployment reference is not looked up
	await ok(
		Effect.gen(function* () {
			const s = yield* story({}, { deploys: deploys([deploy(SHA, 120), deploy("v1.2.3", 600)]) })
			assert.deepStrictEqual(argsOf(s, "commits", CommitArgs), [{ orgId: "org_acme", sha: SHA }])
			s.send(Msg.ClickedToggleDeploys())
			assert.deepStrictEqual(argsOf(s, "commits", CommitArgs), [{ orgId: "org_acme", sha: SHA }])
		}),
	)

	// a deploy row opens its drawer by URL; the drawer reads both sides and the commit's other deploys
	await ok(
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
	)

	// the environment switcher scopes the URL, and All environments clears it
	await ok(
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
	)

	// a Top operations row opens that operation, not the whole tab
	await ok(
		Effect.gen(function* () {
			const s = yield* drawn({}, { ...OVERVIEW_ANSWERED, operations: [operation("GET /charges", 0)] })
			s.click(Locator.text("GET /charges"))
			assert.include(navigated(s)[0]?.url ?? "", 'spanNames=["GET+/charges"]')
		}),
	)

	// an operation row drills into its spans in /traces at span level
	await ok(
		Effect.gen(function* () {
			const s = yield* story()
			s.send(Msg.ClickedOperation({ spanName: "GET /charges" }))
			const [opened] = navigated(s)
			assert.isTrue(Str.startsWith("/traces?")(opened?.url ?? ""))
			const params = new URLSearchParams(Str.slice("/traces?".length)(opened?.url ?? ""))
			assert.strictEqual(params.get("spanNames"), '["GET /charges"]')
			assert.strictEqual(params.get("rootOnly"), "false")
		}),
	)
})

describe("service detail Overview", () => {
	const issueId = (n: number) => `0199b001-0000-7000-8000-00000000000${n}`
	const ISSUE_NEW = {
		id: issueId(1),
		title: "deadlock detected",
		severity: "high",
		occurrenceCount: 12,
		firstSeenAt: DateTime.formatIso(DateTime.makeUnsafe(NOW - 50 * 60_000)),
		lastSeenAt: DateTime.formatIso(DateTime.makeUnsafe(NOW - 60_000)),
	}

	it("a deploy whose errors went up leads the page and tags the issue that arrived with it", async () => {
		await ok(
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
				// The issue opens over the window its count was read in.
				s.expect(Locator.attr("href", `/errors/issues/${issueId(1)}?timePreset=12h`)).toExist()
			}),
		)

		// the issue list stops at five, so a full one can only say how many there are at least
		await ok(
			Effect.gen(function* () {
				const withIssues = (count: number) => ({
					...OVERVIEW_ANSWERED,
					issues: Arr.makeBy(count, (i) => ({ ...ISSUE_NEW, id: issueId(i) })),
					deploys: deploys([deploy("v2.0.0", 60, 0.05), deploy("v1.9.0", 300)]),
				})
				const partial = Locator.text("At least 5 open issues first seen since.", { exact: false })
				const exact = Locator.text("before it. 4 open issues first seen since.", { exact: false })
				;(yield* drawn({}, withIssues(5))).expect(partial).toExist()
				;(yield* drawn({}, withIssues(4))).expect(exact).toExist()
			}),
		)

		// the drawer lists eight operations, says how many it left out, and links each to its traces
		await ok(
			Effect.gen(function* () {
				const moved = Arr.makeBy(11, (i) => ({ ...operation(`GET /op-${i}`, 0.01), spanCount: 100 }))
				const s = yield* drawn(
					{ deploy: "v2.0.0", deployEnv: "production" },
					{
						...OVERVIEW_ANSWERED,
						deploys: deploys([deploy("v2.0.0", 60, 0.05)]),
						deployBefore: moved,
						deployAfter: moved,
						shipped: deploys([]),
					},
				)
				s.expect(Locator.text("3 more not shown")).toExist()
				const href = hrefOf(
					AppRoute.Traces({
						search: {
							services: ["payment-svc"],
							spanNames: ["GET /op-0"],
							rootOnly: false,
							deploymentEnvs: ["production"],
							startTime: "2026-10-01 11:00:00",
							endTime: "2026-10-01 11:30:00",
						},
					}),
				)
				s.expect(Locator.attr("href", href)).toExist()
			}),
		)

		// a fresh deploy too quiet to compare says so, not "no change"
		await ok(
			Effect.gen(function* () {
				const quiet = { ...deploy("v3.0.0", 10), afterSpans: 12, afterErrors: 0 }
				const s = yield* drawn({}, { deploys: deploys([quiet]) })
				s.expect(Locator.text("Too little traffic to compare yet", { exact: false })).toExist()
				s.expect(Locator.text("No change so far", { exact: false })).toBeAbsent()
			}),
		)

		// makes every recorded run reachable when more than five deployments match
		await ok(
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
		)

		// counts a version once while keeping each environment check available
		await ok(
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
		)
	})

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

	it("View all opens the error hub on this service and its one environment", () => {
		expect(serviceIssuesHref("payment-svc", { environments: ["production"] })).toBe(
			"/errors?service=payment-svc&env=production",
		)
		expect(serviceIssuesHref("payment-svc", { environments: ["production", "staging"] })).toBe(
			"/errors?service=payment-svc",
		)
		expect(serviceIssuesHref("payment-svc", {})).toBe("/errors?service=payment-svc")
		expect(serviceIssuesHref("payment-svc", { environments: ["unknown"] })).toBe(
			"/errors?service=payment-svc&env=unknown",
		)
	})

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
							"/infra/gcp/cloudRun/payment-svc?project=acme-prod&region=europe-west1&timePreset=12h",
						),
					),
				).toExist()
				s.expect(Locator.text("Cloud Run service · acme-prod · europe-west1")).toExist()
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

	it("the Operations tab says when it lists only the busiest", async () => {
		const note = Locator.text("the 25 busiest operations at most", { exact: false })
		const named = (count: number) => Arr.makeBy(count, (i) => operation(`GET /${i}`, 0))
		await ok(
			Effect.gen(function* () {
				;(yield* drawn({ tab: "operations" }, { operations: named(24) })).expect(note).toBeAbsent()
				;(yield* drawn({ tab: "operations" }, { operations: named(25) })).expect(note).toExist()
			}),
		)
	})

	it("the Operations tab drills down when pressing Enter or Space on a focused row", async () => {
		for (const key of ["Enter", " "] as const) {
			await ok(
				Effect.gen(function* () {
					const s = yield* drawn(
						{ tab: "operations" },
						{ operations: [operation("GET /charges", 0)] },
					)
					const row = Locator.and(Locator.tag("tr"), Locator.attr("tabindex", "0"))
					s.keydown(row, key).expectDefaultPrevented()
					const [opened] = navigated(s)
					assert.isTrue(Str.startsWith("/traces?")(opened?.url ?? ""))
					const params = new URLSearchParams(Str.slice("/traces?".length)(opened?.url ?? ""))
					assert.strictEqual(params.get("spanNames"), '["GET /charges"]')
					assert.strictEqual(params.get("rootOnly"), "false")
				}),
			)
		}
	})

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

	it("a row of any other kind opens the spans behind its edge", async () => {
		await ok(
			Effect.gen(function* () {
				const s = yield* drawn({ tab: "dependencies" })
				s.loaded("dependencies", DEPENDENCIES)
				s.click(Locator.attr("title", "postgresql · orders"))
				const [asked] = navigated(s)
				assert.include(asked?.url, '/traces?services=["payment-svc"]')
				assert.include(asked?.url, "db.system.name")
				assert.include(asked?.url, "postgresql")
				assert.include(
					Str.replaceAll("+", " ")(asked?.url ?? ""),
					'(db.namespace = "orders" OR server.address = "orders")',
				)
			}),
		)

		for (const key of ["Enter", " "] as const) {
			await ok(
				Effect.gen(function* () {
					const s = yield* drawn({ tab: "dependencies" })
					s.loaded("dependencies", DEPENDENCIES)
					const row = Locator.and(Locator.tag("tr"), Locator.attr("tabindex", "0"))
					s.keydown(row, key).expectDefaultPrevented()
					const [asked] = navigated(s)
					assert.include(asked?.url, '/traces?services=["payment-svc"]')
					assert.include(asked?.url, "db.system.name")
					assert.include(asked?.url, "postgresql")
				}),
			)
		}

		// sampled dependency rows explain their multiplier on hover
		await ok(
			Effect.gen(function* () {
				const s = yield* drawn({ tab: "dependencies" })
				s.loaded("dependencies", {
					...DEPENDENCIES,
					serviceEdges: [
						{
							...DEPENDENCIES.serviceEdges[0]!,
							callCount: 8640,
							estimatedCallCount: 86_400,
							hasSampling: true,
							samplingWeight: 10,
						},
					],
					dbEdges: [
						{
							...DEPENDENCIES.dbEdges[0]!,
							callCount: 4320,
							estimatedCallCount: 43_200,
							hasSampling: true,
							samplingWeight: 10,
						},
					],
					externalEdges: [
						{
							sourceService: "payment-svc",
							targetType: "http",
							targetName: "ledger-svc.internal",
							targetSystem: "",
							p95DurationMs: 8,
							...DEPENDENCY_EDGE,
							callCount: 8640,
							estimatedCallCount: 17_280,
							hasSampling: true,
							samplingWeight: 2,
						},
					],
				})
				s.expect(Locator.attr("title", "Estimated ×10 from 0.1 traced req/s")).toExist()
				s.expect(Locator.attr("title", "Estimated ×6 from 0.4 traced req/s")).toExist()
				s.expect(Locator.attr("aria-label", "Open ledger-svc, 2.4 req/s estimated")).toExist()
			}),
		)

		// custom absolute time range labels format in the selected time zone rather than the browser zone
		await ok(
			Effect.gen(function* () {
				const s = yield* drawn(
					{
						tab: "dependencies",
						startTime: "2026-10-01 00:00:00",
						endTime: "2026-10-01 02:30:00",
					},
					{},
					{ timeZone: "Asia/Tokyo" },
				)
				const picker = Scene.children(s.view, TimeRangePicker)[0]
				const pickerProps = Schema.decodeUnknownSync(TimeRangePickerProps)(picker?.props)
				assert.strictEqual(pickerProps.label, "Oct 1, 09:00 - 11:30")
			}),
		)

		// the Rejecting filter hides endpoints that answered every request below 400
		await ok(
			Effect.gen(function* () {
				const s = yield* drawn(
					{ tab: "api" },
					{ endpoints: [endpoint("/a", 30), endpoint("/b", 20), endpoint("/c", 10)] },
				)
				s.expect(Locator.text("/a")).toExist()
				s.click(HtmlLocator.role("button", { name: "Rejecting > 5%" }))
				s.expect(Locator.text("No endpoints match these filters")).toExist()
			}),
		)
	})
})

describe("the API tab's endpoint drawer", () => {
	const ENDPOINT_DETAIL: EndpointDetail = {
		latencyQuantileLevels: [0.5, 0.99],
		latencyQuantilesMs: [10, 40],
		body: null,
		userAgents: [],
		slowest: [],
	}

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

	it("an API tab whose responses carried no status does not call them all below 400", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn(
					{ tab: "api" },
					{ endpoints: [endpoint("/health")], statusBreakdown: [] },
				)
				s.expect(Locator.text("No status codes recorded in this window")).toExist()
				s.expect(Locator.text("Every response in this window was below 400")).toBeAbsent()
			}),
		))

	it("a status code links to the service's spans that answered with it", () =>
		ok(
			Effect.gen(function* () {
				const s = yield* drawn(
					{ tab: "api", environments: ["production"] },
					{
						endpoints: [endpoint("/health")],
						statusBreakdown: [
							{
								spanName: "GET /health",
								httpStatusCode: "503",
								errorType: "",
								spanCount: 4,
								estimatedSpanCount: 4,
							},
						],
					},
				)
				const link = Locator.attr("title", "Open the traces that answered 503")
				s.expect(link).toHaveAttribute(
					"href",
					"/traces?services=%5B%22payment-svc%22%5D&httpStatusCodes=%5B%22503%22%5D&deploymentEnvs=%5B%22production%22%5D&rootOnly=false&whereClause=span.kind+%3D+%22Server%22&attributeFilters=%5B%7B%22key%22%3A%22span.kind%22%2C%22value%22%3A%22Server%22%7D%5D",
				)
			}),
		))

	it("status codes that are loading or failed do not read as none recorded", () =>
		ok(
			Effect.gen(function* () {
				const input = {
					serviceName: "payment-svc",
					spanName: "GET /health",
					...WINDOW,
					environments: undefined,
				}
				const none = Locator.text("No status codes recorded in this window")
				const s = yield* drawn(
					{ tab: "api", endpoint: "GET /health" },
					{
						endpoints: [endpoint("/health")],
						endpointDetails: [{ args: { orgId: "org_acme", input }, value: ENDPOINT_DETAIL }],
					},
				)
				s.expectMount(MountEndpointPeekKeys())
				s.expect(Locator.text("Status codes")).toExist()
				s.expect(none).toBeAbsent()
				s.loadFailed("statusBreakdown", toLoadFailure(new Error("down")))
				s.expect(none).toBeAbsent()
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
})

describe("service detail, Source maps card", () => {
	const RELEASE = "9b2f0d1e47c6a3b90f2d8e15c4a7b6d3e09f1c28"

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

	it("a full page of unused maps does not claim the older ones were never used", async () => {
		await ok(
			Effect.gen(function* () {
				const maps = [sourceMap(RELEASE, 1), sourceMap(RELEASE, 2)]
				;(yield* withMaps(maps, undefined, true))
					.expect(Locator.text("Not by the newest 2 files"))
					.toExist()
				;(yield* withMaps(maps)).expect(Locator.text("Not yet")).toExist()
			}),
		)
	})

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
})
