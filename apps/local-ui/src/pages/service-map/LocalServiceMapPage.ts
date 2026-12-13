// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/service-map` in Maple Local: the window's services and their calls as the shared map. Its
 * Model, messages and reads are in `def.ts`; the canvas and notice in `MapParts.ts`.
 */
import { Command, Component, Subscription } from "effect/ui"
import type { Html } from "effect/ui/html"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { mapCommands } from "@maple/views/kit/service-map/MapCommands"
import { ServiceMapLoading } from "@maple/views/kit/service-map/MapLoading"
import { VStack } from "@maple/views/kit/Stack"
import * as ServiceMap from "@maple/views/service-map/map/service-map"
import { Number as Num, Array as Arr, Option, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { WIDEST_RANGE } from "../../lib/time"
import { hasNewDataSince, type NativePageProps, rangeOf } from "../../context"
import { RefreshButton, TimeRangeSelect, Toolbar, ToolbarStat, ToolbarStats } from "../../kit/Toolbar"
import {
	localRequestsLayer,
	onRefreshRequested,
	RefetchedInPlace,
	RememberRange,
	RequestPresence,
} from "../../requests"
import {
	CompleteServiceMapReloadSpin,
	durationSecondsOf,
	LocalServiceMapDef,
	type LocalServiceMapModel,
	LocalServiceMapMessage,
	localServiceMapDataLayers,
	paramsHash,
	RefreshServiceMap,
	SaveServiceMapLayout,
	SaveServiceMapPrefs,
	sourceGraphOf,
} from "./def"
import { MapCanvas, NoEdgesNotice } from "./MapParts"

type Queries = Parameters<Parameters<typeof LocalServiceMapDef.view>[0]>[0]["queries"]
type H = Html.H<LocalServiceMapMessage>

const toMap = (message: ServiceMap.Message) => LocalServiceMapMessage.GotMapMessage({ message })

const Content = (h: H, model: LocalServiceMapModel, props: NativePageProps, queries: Queries) => {
	const data = queries.data
	if (AsyncResult.isInitial(data) || (data.waiting && Option.isNone(AsyncResult.value(data))))
		return ServiceMapLoading(h)
	if (AsyncResult.isFailure(data) && Option.isNone(AsyncResult.value(data)))
		return ErrorState(h, {
			failure: Option.getOrElse(AsyncResult.error(data), () => toLoadFailure(data.cause)),
			title: "Couldn't load the service map",
			onRetry: LocalServiceMapMessage.ClickedRetry(),
		})
	return Option.match(AsyncResult.value(data), {
		onNone: () => h.text(""),
		onSome: (rows) => MapCanvas(h, rows, Option.getOrUndefined(model.map), props),
	})
}

export const LocalServiceMapView = (
	h: H,
	model: LocalServiceMapModel,
	props: NativePageProps,
	queries: Queries,
) => {
	const data = AsyncResult.value(queries.data)
	const source = Option.map(model.map, (map) => map.source)
	const serviceCount = Option.match(source, { onNone: () => 0, onSome: (graph) => graph.services.length })
	const nodeCount = Option.match(source, { onNone: () => 0, onSome: (graph) => graph.rawNodes.length })
	const edgeCount = Option.match(data, { onNone: () => 0, onSome: (rows) => rows.edges.length })
	const isEdgeless = Option.exists(data, (rows) => rows.overviews.length > 0 && rows.edges.length === 0)
	const windowNowMs = AsyncResult.isSuccess(queries.window) ? queries.window.value.nowMs : 0
	return VStack(h, { className: "h-full" }).children(
		Toolbar(h).children(
			ToolbarStats(h).children(
				ToolbarStat(h, { value: serviceCount, label: "services" }),
				ToolbarStat(h, { value: edgeCount, label: "connections" }),
				ToolbarStat(h, { value: Num.subtract(nodeCount, serviceCount), label: "databases" }),
			),
			ToolbarStats(h).children(
				RefreshButton(h, {
					isSpinning: model.isReloading,
					hasNewData: hasNewDataSince(props.context, windowNowMs),
					onRefresh: LocalServiceMapMessage.ClickedRefresh(),
				}),
				TimeRangeSelect(h, rangeOf(props.context), (range) =>
					LocalServiceMapMessage.ChangedRange({ range }),
				),
			),
		),
		isEdgeless && NoEdgesNotice(h),
		h.div
			.class(cn("min-h-0 flex-1", refreshingClass(queries.data.waiting && Option.isSome(data))))
			.children(Content(h, model, props, queries)),
	)
}

type MapResult = ReturnType<typeof ServiceMap.update>

/** What follows a map step: its own Commands, and this browser's storage when prefs or drags moved. */
const afterMap = (before: LocalServiceMapModel, result: MapResult) => {
	const map = result.model
	const previous = Option.getOrUndefined(before.map)
	const isPrefsChanged =
		previous !== undefined &&
		(previous.minTrafficPct !== map.minTrafficPct ||
			previous.collapsedNamespaces !== map.collapsedNamespaces)
	const isLayoutChanged = previous !== undefined && previous.snapshots !== map.snapshots
	return {
		map: Option.some(map),
		commands: [
			...Arr.map(mapCommands(result.effects), (command) => Command.map(command, toMap)),
			...(isPrefsChanged
				? [
						SaveServiceMapPrefs.make({
							prefs: {
								minTrafficPct: map.minTrafficPct,
								collapsedNamespaces: map.collapsedNamespaces,
							},
						}),
					]
				: []),
			...(isLayoutChanged ? [SaveServiceMapLayout.make({ snapshots: map.snapshots })] : []),
		],
	}
}

export const initialLocalServiceMapModel: LocalServiceMapModel = {
	refreshVersion: 0,
	isReloading: false,
	map: Option.none(),
}

export const LocalServiceMapPageNoDeps = LocalServiceMapDef.make({
	init: ($) => $.set(initialLocalServiceMapModel),
	update: {
		ClickedRefresh: ($) => {
			if ($.model.isReloading) return $.model
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshServiceMap.make({}))
				.run(RefetchedInPlace.make({}))
				.run(CompleteServiceMapReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedRetry: ($) => $.run(RefreshServiceMap.make({})),
		ChangedRange: ($, { range }) =>
			$.run(RememberRange.make({ range, hash: paramsHash($.props, { range }) })),
		ClickedWidenRange: ($) =>
			$.run(
				RememberRange.make({
					range: WIDEST_RANGE,
					hash: paramsHash($.props, { range: WIDEST_RANGE }),
				}),
			),
		// The graph follows the rows on screen: built the first time the rows and the stored state are
		// both in, refined by later rows.
		ReadSource: ($) => {
			const data = $.queries.data
			const stored = $.queries.stored
			if (!AsyncResult.isSuccess(data) || !AsyncResult.isSuccess(stored)) return $.model
			const source = sourceGraphOf(data.value, durationSecondsOf($.props))
			const result = Option.match($.model.map, {
				onNone: () =>
					ServiceMap.init(source, {
						minTrafficPct: stored.value.prefs.minTrafficPct,
						collapsedNamespaces: stored.value.prefs.collapsedNamespaces,
						focus: Option.none(),
						snapshots: stored.value.snapshots,
						// Local's map frames itself on its first layout, namespace boxes or not.
						isFirstBoxedFitKept: true,
					}),
				onSome: (map) => ServiceMap.setSource(map, source),
			})
			const next = afterMap($.model, result)
			const stepped = $.evolve({ map: next.map }).run(...next.commands)
			// An empty graph renders the signal empty state, which reads the shared signal presence.
			return source.rawNodes.length === 0 ? stepped.run(RequestPresence.make({})) : stepped
		},
		GotMapMessage: ($, { message }) =>
			Option.match($.model.map, {
				onNone: () => $.model,
				onSome: (map) => {
					const next = afterMap($.model, ServiceMap.update(map, message))
					return $.evolve({ map: next.map }).run(...next.commands)
				},
			}),
	},
	subscriptions: ($) => [
		// The stale-data notice's Try again refetches as Refresh does.
		onRefreshRequested(LocalServiceMapMessage.ClickedRefresh()),
		// Starts once the map exists, so its first emit reaches the map it gates.
		Subscription.make("service-map-motion", Option.isSome($.model.map), (hasMap) =>
			hasMap ? Stream.map(ServiceMap.reducedMotionChanges, toMap) : Stream.empty,
		),
	],
	view: (h, model) => LocalServiceMapView(h, model, h.props, h.queries),
})

/** The page drawn at a given Model (a laid-out, selected map): parity renders. */
export const localServiceMapProbe = (model: LocalServiceMapModel) =>
	LocalServiceMapDef.make({
		init: ($) => $.set(model),
		update: ($) => $.model,
		view: (h, current) => LocalServiceMapView(h, current, h.props, h.queries),
	})

export const LocalServiceMapPage = LocalServiceMapPageNoDeps.pipe(
	Component.provide([...localServiceMapDataLayers, ...localRequestsLayer]),
)
