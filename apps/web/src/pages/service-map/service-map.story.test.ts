// `/service-map`, as the Foldkit `service-map` scene tests drove it: its reads, the environment
// default, Reload, the map's focus and the URL, the view switch.
import { Command } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import * as ServiceMap from "@maple/views/service-map/map/service-map"
import { Array as Arr, Effect, Option, Schema, type Scope, String as Str } from "effect"
import { assert, expect, it } from "vitest"

import { fleetDeployment } from "../../lab/deployments-fixture"
import { MAP_RUNTIMES_BUNDLE } from "../../lab/service-map-runtimes-fixture"
import { DbSummaryInput, MapInput } from "../../queries/service-map"
import { NO_INPUTS, scopedRows, serviceHrefOf, sourceGraphOf, tracesHrefOf } from "./derive"

import { AttachFlowCanvas } from "@maple/views/kit/flow/FlowCanvas"
import { TrackResizeDrag } from "@maple/views/kit/Resizable"
import { RunElkLayout, WaitLayoutGrace } from "@maple/views/kit/service-map/MapCommands"
import { CloudflareStatsBox, DbSummaryBox, MapBundleBox, PlanetScaleStatsBox } from "./data"
import { FIXTURE_STORED, serviceMapFixtureProps } from "./fixtures"
import { ServiceMapMessage as Msg } from "./messages"
import { ServiceMapPageNoDeps } from "./ServiceMapPage"
import { ALL_ENVIRONMENTS } from "./derive"
import { DB_NODE, DB_SUMMARY, MAP_AT_LIMIT_BUNDLE, MAP_FACETS_WINDOW, MAP_NOW, MAP_WINDOW } from "./states"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOWS = { window: MAP_WINDOW, facetsWindow: MAP_FACETS_WINDOW, nowMs: MAP_NOW }

/** The reads around the map's own, which most tests leave out. */
const READS = [
	"cloudflare",
	"planetscaleStats",
	"planetscaleInventory",
	"hyperdrives",
	"stored",
	"presence",
	"chartRuntime",
	"themeColors",
] as const

/** `/service-map` with its windows resolved; every other read is left to the test. */
const entered = ({ canReadDeployments = false } = {}) =>
	Effect.gen(function* () {
		const props = serviceMapFixtureProps("org_acme", {})
		const s = yield* Story.make(ServiceMapPageNoDeps, {
			...props,
			context: { ...props.context, canReadDeployments },
		})
		s.loaded("windows", WINDOWS)
		Arr.forEach(["facets", "bundle", ...READS] as const, (name) => {
			s.keepPending(name)
		})
		return s
	})

type Steps = Effect.Success<ReturnType<typeof entered>>

/** The bundle and every overlay in, the stored prefs read: the source Subscription builds the map. */
const withMap = (s: Steps, bundle = MAP_RUNTIMES_BUNDLE) => {
	s.loaded("facets", ["production", "staging"])
		.loaded("bundle", new MapBundleBox(bundle, { ...MAP_WINDOW, deploymentEnv: "production" }))
		.loaded("cloudflare", new CloudflareStatsBox({ services: [] }))
		.loaded("planetscaleStats", new PlanetScaleStatsBox({ databases: [] }))
		.loaded("planetscaleInventory", [])
		.loaded("hyperdrives", [])
		.loaded("stored", FIXTURE_STORED)
	const key = Option.getOrThrow(Arr.findFirst(s.subscriptions, Str.startsWith("service-map-source:")))
	const rows = Option.getOrThrow(Option.fromNullishOr(scopedRows(bundle, null)))
	return s.subscription(
		key,
		Msg.ReadSource({
			source: sourceGraphOf({ ...NO_INPUTS, bundle }, rows, MAP_WINDOW),
			stored: FIXTURE_STORED,
		}),
	)
}

const SignatureArgs = Schema.Struct({ signature: Schema.String })

/** Every layout the map asked for: ELK fails and the grace runs out, so the synchronous one shows. */
const laidOut = (s: Steps): Steps =>
	Arr.reduce(s.pending, s, (current, pending) => {
		const args = Schema.decodeUnknownOption(SignatureArgs)(pending.command.args)
		if (Option.isNone(args)) return current
		const { signature } = args.value
		return pending.command.name === Command.nameOf(RunElkLayout)
			? current.resolve(RunElkLayout, ServiceMap.Message.FailedElkLayout({ signature }))
			: pending.command.name === Command.nameOf(WaitLayoutGrace)
				? current.resolve(WaitLayoutGrace, ServiceMap.Message.ElapsedLayoutGrace({ signature }))
				: current
	})

/** A query's current args, read as `schema`; `undefined` while it is disabled. */
const argsOf = <A>(s: Steps, name: string, schema: Schema.Decoder<A>): A | undefined =>
	Schema.decodeUnknownSync(Schema.UndefinedOr(schema))(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args,
	)

const BundleArgs = Schema.Struct({ orgId: Schema.String, input: MapInput })
const DbArgs = Schema.Struct({ orgId: Schema.String, input: DbSummaryInput })

it.each(["topology", "bundle", "empty topology"] as const)(
	"keeps the wiring dialog closed after recovery from %s",
	(reason) =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ canReadDeployments: true })
				const topology = { deployments: [fleetDeployment(MAP_NOW)], hasMore: false }
				const bundle = new MapBundleBox(MAP_RUNTIMES_BUNDLE, {
					...MAP_WINDOW,
					deploymentEnv: "production",
				})
				s.loaded("facets", ["production"])
					.loaded("bundle", bundle)
					.loaded("topology", topology)
					.send(Msg.ChangedWiringOpen({ open: true }))
					.loaded("topology", topology, { waiting: true })
				assert.isTrue(s.model.isWiringOpen)
				if (reason === "empty topology") s.loaded("topology", { deployments: [], hasMore: false })
				else s.loadFailed(reason, toLoadFailure(new Error("wiring unavailable")))
				assert.isFalse(s.model.isWiringOpen)
				s.loaded("bundle", bundle).loaded("topology", topology)
				assert.isFalse(s.model.isWiringOpen)
			}),
		),
)

it("says when the map holds as many connections as the API sends", async () => {
	const notice = Locator.text(
		"Only the 200 busiest connections are shown. Open a service to see the quieter ones it calls.",
	)
	const drawn = (bundle: typeof MAP_RUNTIMES_BUNDLE) =>
		Effect.gen(function* () {
			const s = yield* HtmlScene.make(ServiceMapPageNoDeps, serviceMapFixtureProps("org_acme", {}))
			s.loaded("windows", WINDOWS)
				.loaded("facets", ["production"])
				.loaded("bundle", new MapBundleBox(bundle, { ...MAP_WINDOW, deploymentEnv: "production" }))
			Arr.forEach(READS, (name) => s.keepPending(name))
			return s
		})
	await expect(
		run(
			Effect.gen(function* () {
				const full = yield* drawn(MAP_AT_LIMIT_BUNDLE)
				full.expect(notice).toExist()
				const small = yield* drawn(MAP_RUNTIMES_BUNDLE)
				small.expect(notice).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()
})

it("service map reads", async () => {
	// a no-production org widens the bundle to every environment; a confirmed production keeps it
	await expect(
		run(
			Effect.gen(function* () {
				const widened = yield* entered()
				widened.loaded("facets", ["staging"]).keepPending("bundle")
				assert.isUndefined(argsOf(widened, "bundle", BundleArgs)?.input.deploymentEnv)
				const kept = yield* entered()
				kept.loaded("facets", ["production"])
				assert.strictEqual(argsOf(kept, "bundle", BundleArgs)?.input.deploymentEnv, "production")
			}),
		),
	).resolves.toBeUndefined()

	// the map is built once the bundle and the stored prefs are in; a database node asks its summary
	await expect(
		run(
			Effect.gen(function* () {
				const s = laidOut(withMap(yield* entered()))
				assert.isTrue(Option.isSome(s.model.map))
				assert.isUndefined(argsOf(s, "dbSummary", DbArgs))
				s.send(Msg.GotMapMessage({ message: ServiceMap.Message.ClickedNode({ nodeId: DB_NODE }) }))
				const input = argsOf(s, "dbSummary", DbArgs)?.input
				assert.deepStrictEqual(
					[input?.dbSystem, input?.dbNamespace, input?.deploymentEnv],
					["postgresql", "fleet", "production"],
				)
				s.keepPending("dbSummary")
			}),
		),
	).resolves.toBeUndefined()
})

it("a database's callers link to their services in the map's environment, its queries to their statement", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const picked = laidOut(withMap(yield* entered()))
				picked.send(
					Msg.GotMapMessage({ message: ServiceMap.Message.ClickedNode({ nodeId: DB_NODE }) }),
				)
				picked.keepPending("dbSummary")
				const s = yield* HtmlScene.make(ServiceMapPageNoDeps, serviceMapFixtureProps("org_acme", {}))
				s.given(picked.model)
				s.loaded("windows", WINDOWS).loaded("facets", ["production"])
				s.loaded(
					"bundle",
					new MapBundleBox(MAP_RUNTIMES_BUNDLE, { ...MAP_WINDOW, deploymentEnv: "production" }),
				)
				Arr.forEach(READS, (name) => s.keepPending(name))
				s.loaded("dbSummary", new DbSummaryBox(DB_SUMMARY))
				s.expectMount(TrackResizeDrag({ orientation: "horizontal" }))
				s.expectMount(
					AttachFlowCanvas({
						minZoom: 0.05,
						maxZoom: 2,
						gestures: {
							panOnScroll: false,
							zoomOnScroll: true,
							zoomOnDoubleClick: true,
							preventScrolling: true,
							translateExtent: null,
						},
					}),
				)
				// A list cut to one line still names its whole statement.
				s.expect(Locator.text("UPDATE positions")).toHaveAttribute(
					"title",
					"UPDATE positions SET lat = $1, lon = $2 WHERE vehicle_id = $3",
				)
				const callers = Arr.filter(
					MAP_RUNTIMES_BUNDLE.dbEdges,
					(edge) => edge.dbNamespace === "fleet",
				)
				expect(callers).not.toHaveLength(0)
				Arr.forEach(callers, (edge) =>
					s
						.expect(HtmlLocator.role("link", { name: edge.sourceService }))
						.toHaveAttribute(
							"href",
							serviceHrefOf({ window: {}, environment: "production" })(edge.sourceService),
						),
				)
			}),
		),
	).resolves.toBeUndefined()
})

it("the panel's links keep the map's range and environment", () => {
	const paramsOf = (href: string) => [...new URL(href, "https://app.maple.dev").searchParams].sort()
	const window = { timePreset: "7d" }
	const staging = { window, environment: "staging" }
	expect(paramsOf(serviceHrefOf(staging)("checkout"))).toEqual([
		["environments", '["staging"]'],
		["timePreset", "7d"],
	])
	expect(paramsOf(tracesHrefOf(staging, "checkout"))).toEqual([
		["deploymentEnvs", '["staging"]'],
		["rootOnly", "false"],
		["services", '["checkout"]'],
		["timePreset", "7d"],
	])
	const everywhere = { window, environment: ALL_ENVIRONMENTS }
	expect(paramsOf(serviceHrefOf(everywhere)("checkout"))).toEqual([["timePreset", "7d"]])
	const unset = { window, environment: "" }
	expect(paramsOf(serviceHrefOf(unset)("checkout"))).toEqual([["timePreset", "7d"]])
})
