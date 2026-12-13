// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// `/service-map`, as the Foldkit `service-map` scene tests drove it: its reads, the environment
// default, Reload, the map's focus and the URL, the view switch.
import { Command, Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import * as ServiceMap from "@maple/views/service-map/map/service-map"
import { Array as Arr, Effect, Option, Schema, type Scope, String as Str } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../app-requests"
import { MAP_RUNTIMES_BUNDLE } from "../../lab/service-map-runtimes-fixture"
import { DbSummaryInput, MapInput } from "../../queries/service-map"
import { NO_INPUTS, scopedRows, sourceGraphOf } from "./derive"
import { searchHref } from "./update"
import { RunElkLayout, WaitLayoutGrace } from "@maple/views/kit/service-map/MapCommands"
import { CloudflareStatsBox, MapBundleBox, PlanetScaleStatsBox } from "./data"
import { FIXTURE_STORED, serviceMapFixtureProps } from "./fixtures"
import { CompleteServiceMapReloadSpin, RefreshServiceMap, ServiceMapMessage as Msg } from "./messages"
import { ServiceMapPageNoDeps } from "./ServiceMapPage"
import { DB_NODE, MAP_FACETS_WINDOW, MAP_NOW, MAP_WINDOW } from "./states"

type Search = Parameters<typeof serviceMapFixtureProps>[1]

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOWS = { window: MAP_WINDOW, facetsWindow: MAP_FACETS_WINDOW, nowMs: MAP_NOW }

/** `/service-map` on `search`, its windows resolved; every other read is left to the test. */
const entered = (search: Search = {}, pinnedNamespace: string | null = null) =>
	Effect.gen(function* () {
		const s = yield* Story.make(
			ServiceMapPageNoDeps,
			serviceMapFixtureProps("org_acme", search, pinnedNamespace),
		)
		s.loaded("windows", WINDOWS)
		Arr.forEach(
			[
				"facets",
				"bundle",
				"cloudflare",
				"planetscaleStats",
				"planetscaleInventory",
				"hyperdrives",
				"stored",
				"presence",
				"chartRuntime",
				"themeColors",
			] as const,
			(name) => {
				s.keepPending(name)
			},
		)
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

/** A new URL search: the props change, then the route Subscription reports it. */
const routeTo = (s: Steps, search: Search) => {
	s.props((props) => ({ ...props, search }))
	const href = searchHref(search)
	return s.subscription(`service-map-route:${JSON.stringify(href)}`, Msg.ReadRoute({ href }))
}

/** Acknowledges every navigation the page asked for. */
const settleNavigations = (s: Steps) =>
	Arr.reduce(navigations(s), s, (current) => current.resolve(Navigate, Component.noop))

/** A query's current args, read as `schema`; `undefined` while it is disabled. */
const argsOf = <A>(s: Steps, name: string, schema: Schema.Decoder<A>): A | undefined =>
	Schema.decodeUnknownSync(Schema.UndefinedOr(schema))(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args,
	)

const BundleArgs = Schema.Struct({ orgId: Schema.String, input: MapInput })
const DbArgs = Schema.Struct({ orgId: Schema.String, input: DbSummaryInput })
const WindowArgs = Schema.Struct({
	timeZone: Schema.String,
	refreshVersion: Schema.Number,
	preset: Schema.String,
})
const FacetsArgs = Schema.Struct({ refresh: Schema.Boolean })

const NavigateArgs = Schema.Struct({ url: Schema.String, isReplace: Schema.Boolean })

/** The navigations the page asked for, URLs decoded. */
const navigations = (s: Steps) =>
	Arr.flatMap(s.pending, (pending) => {
		const decoded = Schema.decodeUnknownOption(NavigateArgs)(pending.command.args)
		return pending.command.name === Navigate.key && Option.isSome(decoded)
			? [{ ...decoded.value, url: decodeURIComponent(decoded.value.url) }]
			: []
	})

const mapOf = (s: Steps) => Option.getOrThrow(s.model.map)

describe("service map reads", () => {
	it("entry asks the bundle for production and every overlay for the resolved window", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					assert.deepStrictEqual(argsOf(s, "bundle", BundleArgs)?.input, {
						startTime: MAP_WINDOW.startTime,
						endTime: MAP_WINDOW.endTime,
						deploymentEnv: "production",
					})
					Arr.forEach(
						["cloudflare", "planetscaleStats", "planetscaleInventory", "hyperdrives"],
						(name) => {
							assert.isTrue(Arr.some(s.queryInfo, (info) => info.name === name))
						},
					)
				}),
			),
		).resolves.toBeUndefined())

	it("a no-production org widens the bundle to every environment; a confirmed production keeps it", () =>
		expect(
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
		).resolves.toBeUndefined())

	it("a zone change re-resolves the window in the new zone", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({ timePreset: "today" })
					s.props((props) => ({
						...props,
						context: { ...props.context, timeZone: "Europe/Berlin" },
					}))
					assert.strictEqual(argsOf(s, "windows", WindowArgs)?.timeZone, "Europe/Berlin")
					s.keepPending("windows")
				}),
			),
		).resolves.toBeUndefined())

	it("Reload re-resolves the window and reads the facets again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = laidOut(withMap(yield* entered()))
					s.send(Msg.ClickedReload()).expectExact(CompleteServiceMapReloadSpin, RefreshServiceMap)
					assert.isTrue(s.model.isReloading)
					s.resolve(RefreshServiceMap, Component.noop)
					s.resolve(CompleteServiceMapReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
					assert.strictEqual(argsOf(s, "windows", WindowArgs)?.refreshVersion, 1)
					s.loaded("windows", WINDOWS)
					assert.isTrue(argsOf(s, "facets", FacetsArgs)?.refresh)
					s.keepPending("facets")
				}),
			),
		).resolves.toBeUndefined())

	it("the map is built once the bundle and the stored prefs are in; a database node asks its summary", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = laidOut(withMap(yield* entered()))
					assert.isTrue(Option.isSome(s.model.map))
					assert.isUndefined(argsOf(s, "dbSummary", DbArgs))
					s.send(
						Msg.GotMapMessage({ message: ServiceMap.Message.ClickedNode({ nodeId: DB_NODE }) }),
					)
					const input = argsOf(s, "dbSummary", DbArgs)?.input
					assert.deepStrictEqual(
						[input?.dbSystem, input?.dbNamespace, input?.deploymentEnv],
						["postgresql", "fleet", "production"],
					)
					s.keepPending("dbSummary")
				}),
			),
		).resolves.toBeUndefined())
})

describe("service map navigation", () => {
	it("focusing a service from the map writes it to the URL, replacing the entry", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = laidOut(withMap(yield* entered()))
					s.send(
						Msg.GotMapMessage({
							message: ServiceMap.Message.ClickedNode({ nodeId: "fleet-api" }),
						}),
					)
					laidOut(s).send(Msg.GotMapMessage({ message: ServiceMap.Message.ClickedFocusSelected() }))
					laidOut(s)
					assert.deepStrictEqual(
						Arr.map(navigations(s), ({ url, isReplace }) => [url, isReplace]),
						[["/service-map?focusService=fleet-api", true]],
					)
					settleNavigations(s)
				}),
			),
		).resolves.toBeUndefined())

	it("the URL's focus reaches the map without navigating again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = laidOut(withMap(yield* entered()))
					laidOut(routeTo(s, { focusService: "fleet-api", focusMode: "hide" }))
					assert.deepStrictEqual(
						Option.map(mapOf(s).focus, (focus) => focus.mode),
						Option.some("hide"),
					)
					assert.lengthOf(navigations(s), 0)
				}),
			),
		).resolves.toBeUndefined())

	it("the view switch and the environment select navigate", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					s.send(Msg.ClickedView({ view: "3d" }))
					assert.deepStrictEqual(
						Arr.map(navigations(s), (navigation) => navigation.url),
						["/service-map?view=3d"],
					)
					settleNavigations(s).send(Msg.PickedEnvironment({ value: "__all__" }))
					assert.deepStrictEqual(
						Arr.map(navigations(s), (navigation) => navigation.url),
						["/service-map?environment=__all__"],
					)
					settleNavigations(s)
				}),
			),
		).resolves.toBeUndefined())
})

describe("service map particle motion", () => {
	it("waits for the map, then opens the particle gate when motion is allowed, and closes it again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					assert.include(s.subscriptions, "service-map-motion:false")
					laidOut(withMap(s))
					assert.include(s.subscriptions, "service-map-motion:true")
					assert.isTrue(mapOf(s).reducedMotion)
					s.subscription(
						"service-map-motion:true",
						Msg.GotMapMessage({
							message: ServiceMap.Message.ChangedReducedMotion({ reduced: false }),
						}),
					)
					assert.isFalse(mapOf(s).reducedMotion)
					s.subscription(
						"service-map-motion:true",
						Msg.GotMapMessage({
							message: ServiceMap.Message.ChangedReducedMotion({ reduced: true }),
						}),
					)
					assert.isTrue(mapOf(s).reducedMotion)
				}),
			),
		).resolves.toBeUndefined())
})
