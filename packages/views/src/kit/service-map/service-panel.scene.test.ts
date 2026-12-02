// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The service map's service panel (Effect UI), as the Foldkit `service-map/panel/service-panel`
// scene tests drove it: databases, metrics and peers, the identity section and the app's tab.
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { classifyServiceIdentity, EMPTY_SERVICE_IDENTITY_SIGNALS } from "@maple/domain/service-identity"
import { Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import {
	DEFAULT_BENCH_PARAMS,
	DURATION_SECONDS,
	generateBenchGraph,
} from "../../fixtures/service-map-bench-fixture"
import { buildSourceGraph } from "../../service-map/map/graph"
import * as ServiceMap from "../../service-map/map/service-map"
import { ServicePanel } from "./ServicePanel"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const bench = generateBenchGraph({ ...DEFAULT_BENCH_PARAMS, services: 6, edges: 8, rps: "med", seed: 5 })
const caller = bench.edges[0]
const serviceId = caller?.sourceService ?? ""
const callee = caller?.targetService ?? ""
const dbCaller = bench.dbEdges[0]?.sourceService ?? ""

const mapOf = (withIdentity: boolean) =>
	ServiceMap.init(
		buildSourceGraph({
			edges: bench.edges,
			dbEdges: bench.dbEdges,
			serviceOverviews: bench.overviews,
			durationSeconds: DURATION_SECONDS,
			...(withIdentity && {
				identities: new Map([
					[
						serviceId,
						classifyServiceIdentity({
							...EMPTY_SERVICE_IDENTITY_SIGNALS,
							scopeNames: ["effect"],
							serverSpans: 80,
							classifiedSpans: 100,
						}),
					],
				]),
			}),
		}),
		{ minTrafficPct: 0, focus: Option.none() },
	).model

const PLAIN_MAP = mapOf(false)
const IDENTITY_MAP = mapOf(true)

const HostMessage = UiSchema.TaggedEnum({ GotMap: {}, PickedTab: {} })

/** A page that draws the panel for `serviceId`, with or without the app's Infrastructure tab. */
const Host = Html.component({
	name: "ServicePanelHost",
	props: Schema.Struct({
		serviceId: Schema.String,
		withInfrastructure: Schema.Boolean,
		withIdentity: Schema.Boolean,
	}),
	model: Schema.Struct({}),
	message: HostMessage,
}).make({
	init: () => ({}),
	update: { GotMap: ($) => $.model, PickedTab: ($) => $.model },
	view: (h) =>
		ServicePanel(h, {
			serviceId: h.props.serviceId,
			map: h.props.withIdentity ? IDENTITY_MAP : PLAIN_MAP,
			overviews: bench.overviews,
			edges: bench.edges,
			dbEdges: bench.dbEdges,
			platform: undefined,
			durationSeconds: DURATION_SECONDS,
			serviceHref: (service) => `/services/${service}`,
			tracesHref: `/traces?service=${serviceId}`,
			toMapMessage: () => HostMessage.GotMap(),
			infrastructure: h.props.withInfrastructure
				? {
						selected: "service",
						onSelect: () => HostMessage.PickedTab(),
						count: 2,
						content: () => [h.span.children("the infra tab")],
					}
				: undefined,
		}),
})

const opened = (
	props: Partial<{ serviceId: string; withInfrastructure: boolean; withIdentity: boolean }> = {},
) => HtmlScene.make(Host, { serviceId, withInfrastructure: false, withIdentity: false, ...props })

describe("the service map's service panel", () => {
	it("lists the databases the service calls", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened({ serviceId: dbCaller })
				assert.strictEqual(Locator.textOf(s.get(Locator.text("Databases"))), "Databases")
			}),
		))

	it("without an Infrastructure tab, shows the service's metrics and peers with no tab strip", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.expect(Locator.text(serviceId)).toExist()
				s.expect(Locator.text("Throughput")).toExist()
				s.expect(Locator.text("Dependencies")).toExist()
				s.expect(HtmlLocator.role("link", { name: "View service" })).toHaveAttribute(
					"href",
					`/services/${serviceId}`,
				)
				s.expect(HtmlLocator.role("link", { name: "View traces" })).toHaveAttribute(
					"href",
					`/traces?service=${serviceId}`,
				)
				s.expect(HtmlLocator.role("link", { name: callee })).toHaveAttribute(
					"href",
					`/services/${callee}`,
				)
				assert.isUndefined(s.query(HtmlLocator.role("tab", { name: /Infrastructure/ })))
			}),
		))

	it("names the service's kind and framework and the signals behind them", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened({ withIdentity: true })
				assert.strictEqual(Locator.textOf(s.get(Locator.text("Identity"))), "Identity")
				s.expect(Locator.text("API · Effect")).toExist()
				s.expect(Locator.text("kind inferred from spans")).toExist()
				s.expect(Locator.text("80% Server")).toHaveText("80% Server")
			}),
		))

	it("shows no Identity section for a service without one", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				assert.isUndefined(s.query(Locator.text("Identity")))
			}),
		))

	it("with the app's Infrastructure tab, the tab strip carries its count", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened({ withInfrastructure: true })
				assert.match(Locator.textOf(s.get(HtmlLocator.role("tab", { name: /Infrastructure/ }))), /2/)
				s.expect(HtmlLocator.role("tab", { name: /Infrastructure\s*2/ })).toExist()
			}),
		))
})
