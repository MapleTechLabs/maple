// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, Component, Mount, Subscription, UiSchema } from "@effect/ui"
import { BrowserHost, Html } from "@effect/ui/html"
import {
	BENCH_CLOUDFLARE_SERVICES,
	type BenchParams as LegacyBenchParams,
	DEFAULT_BENCH_PARAMS,
	DURATION_SECONDS,
	generateBenchGraph,
	refreshBenchMetrics,
} from "@maple/views/fixtures/service-map-bench-fixture"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { mapCommands } from "@maple/views/kit/service-map/MapCommands"
import { ServiceMapView } from "@maple/views/kit/service-map/ServiceMapView"
import type { DeclutterFocus } from "@maple/views/service-map/graph/service-map-declutter"
import { benchHarnessStream, HarnessMessage } from "@maple/views/service-map/map/bench-harness"
import { buildSourceGraph } from "@maple/views/service-map/map/graph"
import * as ServiceMap from "@maple/views/service-map/map/service-map"
import * as Canvas from "@maple/views/service-map/xyflow/canvas"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Effect, Option, Schema, Stream } from "effect"
import { nativeTelemetry } from "../../../platform/telemetry"
import type { LabEntry } from "../../define"

// `/lab/bench/service-map` (Effect UI):
// the synthetic topology at `?services=&edges=&rps=&seed=&groups=&minTraffic=&focus=`, with the
// namespace-group switch and the `window.__smBench` perf harness.

const BenchParams = Schema.Struct({
	services: Schema.Number,
	edges: Schema.Number,
	rps: Schema.Literals(["low", "med", "high"]),
	seed: Schema.Number,
	groups: Schema.Number,
	minTraffic: Schema.Number,
	focus: Schema.String,
})
type BenchParams = typeof BenchParams.Type

/** TanStack search semantics: each value is JSON when it parses, else the raw string. */
const readParams = Effect.sync((): BenchParams => {
	const search = new URLSearchParams(location.search)
	const number = (key: keyof LegacyBenchParams, fallback: number) => {
		const value = Number(search.get(key))
		return search.has(key) && Number.isFinite(value) ? value : fallback
	}
	const rps = search.get("rps")
	return {
		services: number("services", DEFAULT_BENCH_PARAMS.services),
		edges: number("edges", DEFAULT_BENCH_PARAMS.edges),
		rps: rps === "low" || rps === "med" || rps === "high" ? rps : DEFAULT_BENCH_PARAMS.rps,
		seed: number("seed", DEFAULT_BENCH_PARAMS.seed),
		groups: number("groups", DEFAULT_BENCH_PARAMS.groups),
		minTraffic: number("minTraffic", DEFAULT_BENCH_PARAMS.minTraffic),
		focus: search.get("focus") ?? DEFAULT_BENCH_PARAMS.focus,
	}
})

const BenchModel = Schema.Struct({ params: BenchParams, map: ServiceMap.Model })
type BenchModel = typeof BenchModel.Type

const BenchMessage = UiSchema.TaggedEnum({
	GotMapMessage: { message: ServiceMap.Message },
	ClickedNamespaceGroups: { groups: Schema.Number },
	RequestedHarnessCamera: { message: HarnessMessage },
})
type BenchMessage = typeof BenchMessage.Type

const toMap = (message: ServiceMap.Message): BenchMessage => BenchMessage.GotMapMessage({ message })

const initMap = (params: BenchParams) => {
	// The bench renders revision 0 of its metric refresh, not the raw generated graph.
	const graph = refreshBenchMetrics(generateBenchGraph(params), 0)
	const source = buildSourceGraph({
		edges: graph.edges,
		dbEdges: graph.dbEdges,
		serviceOverviews: graph.overviews,
		durationSeconds: DURATION_SECONDS,
		serviceWorkloads: graph.workloads,
		platforms: graph.platforms,
		runtimes: graph.runtimes,
		cloudflareServices: [...BENCH_CLOUDFLARE_SERVICES],
		faasNames: new Map(),
		planetscaleDatabases: new Map(),
		planetscaleStats: [],
	})
	const focus: Option.Option<DeclutterFocus> = params.focus
		? Option.some({ serviceId: params.focus, hops: 1, mode: "dim" })
		: Option.none()
	return ServiceMap.init(source, { minTrafficPct: params.minTraffic > 0 ? params.minTraffic : 0, focus })
}

/** Push the group count into the URL. */
const PushBenchGroups = Command.make("PushBenchGroups", { args: { groups: Schema.Number } }, ({ groups }) =>
	Effect.sync(() => {
		const search = new URLSearchParams(location.search)
		search.set("groups", String(groups))
		history.pushState(null, "", `${location.pathname}?${search}`)
	}).pipe(Effect.as(Component.noop)),
)

/** Installs `window.__smBench` on the bench root; its camera requests return as messages. */
const AttachBenchHarness = Mount.makeStream("AttachBenchHarness", {}, (element: HTMLElement) =>
	benchHarnessStream(element),
)

const mapStepCommands = (step: ServiceMap.MapStep) =>
	Arr.map(mapCommands(step.effects), (command) => Command.map(command, toMap))

const GROUP_OPTIONS = [0, 3, 6, 10]

type H = Html.H<BenchMessage>

/** The namespace-group switch drawn over the map. */
const GroupSwitch = (h: H, groups: number) =>
	h.div
		.class(
			"absolute left-1/2 top-2 z-60 flex -translate-x-1/2 items-center gap-1 rounded-md border border-border bg-surface-float px-2 py-1 backdrop-blur-sm",
		)
		.children(
			Eyebrow(h, {}, ["Namespace groups"]),
			...Arr.map(GROUP_OPTIONS, (option) =>
				h.button
					.attrs({
						type: "button",
						class: cn(
							"rounded-sm px-1.5 py-0.5 font-mono text-2xs",
							option === groups
								? "bg-primary text-primary-foreground"
								: "text-muted-foreground hover:text-foreground active:text-foreground",
						),
					})
					.on("click", BenchMessage.ClickedNamespaceGroups({ groups: option }))
					.children(option === 0 ? "off" : String(option)),
			),
		)

const ServiceMapBench = Html.component({
	name: "ServiceMapBench",
	props: BenchParams,
	model: BenchModel,
	message: BenchMessage,
}).make({
	init: ($) => {
		const map = initMap($.props)
		return $.set({ params: $.props, map: map.model }).run(...mapStepCommands(map))
	},
	update: {
		GotMapMessage: ($, { message }) => {
			const next = ServiceMap.update($.model.map, message)
			return $.evolve({ map: next.model }).run(...mapStepCommands(next))
		},
		// A new grouping starts a fresh map, as the page keyed on its params would.
		ClickedNamespaceGroups: ($, { groups }) => {
			const params = { ...$.model.params, groups }
			const map = initMap(params)
			return $.set({ params, map: map.model })
				.run(...mapStepCommands(map))
				.run(PushBenchGroups.make({ groups }))
		},
		// The perf harness pins and frames the camera the way a user gesture would.
		RequestedHarnessCamera: ($, { message }) => {
			const next = ServiceMap.update(
				$.model.map,
				HarnessMessage.match(message, {
					RequestedCamera: ({ viewport }) =>
						ServiceMap.Message.GotCanvasMessage({
							message: Canvas.Message.ChangedViewport({ viewport }),
						}),
					RequestedFit: () => ServiceMap.Message.ClickedResort(),
				}),
			)
			return $.evolve({ map: next.model }).run(...mapStepCommands(next))
		},
	},
	subscriptions: () => [
		Subscription.make("service-map-motion", true, () =>
			Stream.map(ServiceMap.reducedMotionChanges, toMap),
		),
	],
	view: (h, model) =>
		h.div.class("relative h-screen w-screen").children(
			GroupSwitch(h, model.params.groups),
			h.div
				.attrs({ class: "h-screen w-screen bg-background", "data-testid": "service-map-bench" })
				.onMount(
					AttachBenchHarness().pipe(
						Mount.map((message) => BenchMessage.RequestedHarnessCamera({ message })),
					),
				)
				.children(ServiceMapView(h, { model: model.map, onMessage: toMap })),
		),
})

export const lab: LabEntry = {
	title: "Service map",
	start: (container) => {
		Effect.runFork(
			Effect.scoped(
				Effect.andThen(
					BrowserHost.mountEffect(ServiceMapBench, readParams, container, {
						head: false,
						key: "service-map-bench",
						// oxlint-disable-next-line effecttsgo/strict-effect-provide -- the bench's mount is its entry point
					}).pipe(Effect.provide(nativeTelemetry)),
					Effect.never,
				),
			),
		)
	},
}
