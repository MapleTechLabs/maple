import { Command } from "effect/ui"
import * as Chart from "@maple/views/charts/chart"
import { type MapCommand, mapCommands } from "@maple/views/kit/service-map/MapCommands"
import { focusToggleGroupItem } from "@maple/views/kit/ToggleGroup"
import { DB_NODE_PREFIX } from "@maple/views/service-map/graph/service-map-utils"
import type { SourceGraph } from "@maple/views/service-map/map/graph"
import * as ServiceMap from "@maple/views/service-map/map/service-map"
import { sameFocus, Stored } from "@maple/views/service-map/map/state"
import { Number as Num, Array as Arr, Option, Schema, String as Str } from "effect"
import * as Scene3d from "./model/scene3d"
import * as Tiles from "./model/tiles/update"
import { AppRoute, hrefOf } from "../../route"
import { Navigate, ShowToast } from "../../app-requests"
import { rejectedRangeTitle } from "../../kit/TimeRangePicker"
import { DEFAULT_PRESET, focusOf, type Search, withFocus } from "./derive"
import {
	CompleteServiceMapReloadSpin,
	LoadServiceMapWorld,
	MapView,
	RefreshServiceMap,
	RetryServiceMapFacets,
	SaveServiceMapStored,
	SaveServiceMapWorld,
	ServiceMapMessage as Msg,
} from "./messages"
import { topologyOf } from "./Scene3dView"

// The page's update, pure: each step returns the next Model and the Commands to run. The map, the
// 3D viewport and the tile board keep their Foldkit Models and are folded here, as the Foldkit
// page folded them; their Commands run as Effect UI Commands.

export const ServiceMapModel = Schema.Struct({
	/** The URL's search as last read: a change moves the map's focus and the 3D viewport. */
	routeHref: Schema.String,
	view: MapView,
	/** Built once the bundle and the stored prefs are both in; later reads refine it. */
	map: Schema.Option(ServiceMap.Model),
	/** The service panel's tab, back on Service when the panel closes or changes kind. */
	serviceTab: Schema.String,
	dbCharts: Schema.Struct({ volume: Chart.Model, latency: Chart.Model }),
	scene3d: Scene3d.Model,
	tiles: Tiles.Model,
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	isWiringOpen: Schema.Boolean,
})
export type ServiceMapModel = typeof ServiceMapModel.Type
type Model = ServiceMapModel

const toMap = (message: ServiceMap.Message) => Msg.GotMapMessage({ message })

const mapCommand = (command: MapCommand) => Command.map(command, toMap)

const focusPerspective = (label: string, index: number) =>
	focusToggleGroupItem(label, index, Msg.CompletedFocusPerspective())

export type ServiceMapCommand =
	| ReturnType<typeof mapCommand>
	| ReturnType<typeof focusPerspective>
	| ReturnType<typeof Navigate.make>
	| ReturnType<typeof SaveServiceMapStored.make>
	| ReturnType<typeof LoadServiceMapWorld.make>
	| ReturnType<typeof SaveServiceMapWorld.make>
	| ReturnType<typeof CompleteServiceMapReloadSpin.make>
	| ReturnType<typeof RefreshServiceMap.make>
	| ReturnType<typeof RetryServiceMapFacets.make>
	| ReturnType<typeof ShowToast.make>

export type Step = Readonly<{ model: Model; commands: ReadonlyArray<ServiceMapCommand> }>

/** What a step reads besides the Model: the page's org, the URL and whether the reads are in. */
export type StepContext = Readonly<{ orgId: string; search: Search }>

const step = (model: Model, commands: ReadonlyArray<ServiceMapCommand> = []): Step => ({ model, commands })

const andThen = (first: Step, next: (model: Model) => Step): Step => {
	const second = next(first.model)
	return { model: second.model, commands: [...first.commands, ...second.commands] }
}

export const searchHref = (search: Search) => hrefOf(AppRoute.ServiceMap({ search }))

export const navigateTo = (search: Search, isReplace = false) =>
	Navigate.make({ url: searchHref(search), isReplace })

export const init = (search: Search): Model => ({
	routeHref: searchHref(search),
	view: search.view ?? "2d",
	map: Option.none(),
	serviceTab: "service",
	dbCharts: { volume: Chart.init(), latency: Chart.init() },
	scene3d: Scene3d.init(),
	tiles: Tiles.init(),
	refreshVersion: 0,
	isReloading: false,
	isWiringOpen: false,
})

const panelKind = (selectedId: Option.Option<string>) =>
	Option.getOrNull(
		Option.map(selectedId, (id) => (Str.startsWith(DB_NODE_PREFIX)(id) ? "database" : "service")),
	)

/**
 * What the page does after the map moved: the focus goes to the URL (replace), prefs and drags go to
 * localStorage. The service panel's tab resets when the panel closes or changes kind.
 */
const afterMap = (
	before: Option.Option<ServiceMap.Model>,
	map: ServiceMap.Model,
	result: ReturnType<typeof ServiceMap.update>,
	model: Model,
	context: StepContext,
): Step => {
	const previous = Option.getOrUndefined(before)
	const isSaveNeeded =
		previous !== undefined &&
		(previous.minTrafficPct !== map.minTrafficPct ||
			previous.collapsedNamespaces !== map.collapsedNamespaces ||
			previous.snapshots !== map.snapshots)
	const serviceTab =
		previous !== undefined && panelKind(previous.selectedId) === panelKind(map.selectedId)
			? model.serviceTab
			: "service"
	const stored: Stored = {
		prefs: { minTrafficPct: map.minTrafficPct, collapsedNamespaces: map.collapsedNamespaces },
		snapshots: map.snapshots,
	}
	const isFocusMoved = !sameFocus(map.focus, focusOf(context.search))
	return step({ ...model, map: Option.some(map), serviceTab }, [
		...Arr.map(mapCommands(result.effects), mapCommand),
		...(isSaveNeeded ? [SaveServiceMapStored.make({ orgId: context.orgId, stored })] : []),
		...(isFocusMoved ? [navigateTo(withFocus(context.search, map.focus), true)] : []),
	])
}

/** One map step and what follows from it. */
export const withMapStep = (
	model: Model,
	result: ReturnType<typeof ServiceMap.update>,
	context: StepContext,
): Step => afterMap(model.map, result.model, result, model, context)

/** The graph's reads settled anew: the map is created the first time, refined after. */
export const readSource = (model: Model, source: SourceGraph, stored: Stored, context: StepContext): Step =>
	withMapStep(
		model,
		Option.match(model.map, {
			onNone: () =>
				ServiceMap.init(source, {
					minTrafficPct: stored.prefs.minTrafficPct,
					collapsedNamespaces: stored.prefs.collapsedNamespaces,
					focus: focusOf(context.search),
					snapshots: stored.snapshots,
				}),
			onSome: (map) => ServiceMap.setSource(map, source),
		}),
		context,
	)

/** A new search: its focus reaches the map, and entering 3D starts the viewport's view state over. */
export const readRoute = (model: Model, href: string, context: StepContext): Step => {
	if (href === model.routeHref) return step(model)
	const view = context.search.view ?? "2d"
	const entered: Model = {
		...model,
		routeHref: href,
		isWiringOpen: false,
		view,
		scene3d: view === "3d" && model.view !== "3d" ? Scene3d.reenter(model.scene3d) : model.scene3d,
	}
	return Option.match(entered.map, {
		onNone: () => step(entered),
		onSome: (map) => withMapStep(entered, ServiceMap.setFocus(map, focusOf(context.search)), context),
	})
}

/** The 3D view's step; a pick becomes the map's `onSelect`, its transport the page's Commands. */
export const withScene3d = (model: Model, message: Scene3d.Message, context: StepContext): Step => {
	const next = Scene3d.update(model.scene3d, message)
	const focus =
		message._tag === "GotPerspectiveMessage" && message.message._tag === "PressedArrowKey"
			? [focusPerspective(model.scene3d.perspectiveGroup.label, message.message.index)]
			: []
	const lifted = step({ ...model, scene3d: next.model }, focus)
	const out = next.outMessage
	if (out === undefined) return lifted
	return Scene3d.OutMessage.match(out, {
		RequestedWorld: () =>
			andThen(lifted, (current) => step(current, [LoadServiceMapWorld.make({ orgId: context.orgId })])),
		SavedWorldOps: ({ batch, ops }) =>
			andThen(lifted, (current) =>
				step(current, [SaveServiceMapWorld.make({ orgId: context.orgId, batch, ops })]),
			),
		Selected: ({ nodeId }) =>
			andThen(lifted, (current) =>
				Option.match(current.map, {
					onNone: () => step(current),
					onSome: (map) =>
						withMapStep(
							current,
							ServiceMap.update(map, ServiceMap.Message.PickedNode({ nodeId })),
							context,
						),
				}),
			),
	})
}

/** The tile view's step over the live map; a pick becomes the map's `onSelect`. */
export const withTiles = (model: Model, message: Tiles.Message, context: StepContext): Step =>
	Option.match(model.map, {
		onNone: () => step(model),
		onSome: (map) => {
			const next = Tiles.update(model.tiles, message, topologyOf(map))
			const lifted = { ...model, tiles: next.model }
			if (next.outMessage === undefined) return step(lifted)
			const picked = ServiceMap.Message.PickedNode({ nodeId: next.outMessage.nodeId })
			return withMapStep(lifted, ServiceMap.update(map, picked), context)
		},
	})

/** Lays the tile board out for the map as it changes, once the Tiles view has been opened. */
export const syncTiles = (result: Step): Step => {
	const { model } = result
	if (Option.isNone(model.map) || (model.view !== "tiles" && model.tiles.layoutKey === null)) return result
	const tiles = Tiles.sync(model.tiles, topologyOf(model.map.value))
	return tiles === model.tiles ? result : { ...result, model: { ...model, tiles } }
}

export const reload = (model: Model): Step => {
	const refreshVersion = Num.increment(model.refreshVersion)
	return step({ ...model, refreshVersion, isReloading: true }, [
		CompleteServiceMapReloadSpin.make({ version: refreshVersion }),
	])
}

/** Every message's step: what the component applies, and what the model tests drive. */
export const update = (model: Model, message: Msg, context: StepContext): Step =>
	syncTiles(
		Msg.match(message, {
			ReadRoute: ({ href }) => readRoute(model, href, context),
			ReadSource: ({ source, stored }) => readSource(model, source, stored, context),
			GotMapMessage: ({ message: inner }) =>
				Option.match(model.map, {
					onNone: () => step(model),
					onSome: (map) => withMapStep(model, ServiceMap.update(map, inner), context),
				}),
			GotScene3dMessage: ({ message: inner }) => withScene3d(model, inner, context),
			GotTilesMessage: ({ message: inner }) => withTiles(model, inner, context),
			GotChartMessage: ({ chart, message: inner }) =>
				step({
					...model,
					dbCharts: {
						...model.dbCharts,
						[chart]: Chart.update(model.dbCharts[chart], inner),
					},
				}),
			// An answer for another org (the user switched while it was in flight) is dropped.
			CompletedLoadWorld: ({ orgId, result }) =>
				orgId === context.orgId
					? withScene3d(model, Scene3d.Message.LoadedWorld({ result }), context)
					: step(model),
			CompletedSaveWorld: ({ orgId, batch, result }) =>
				orgId === context.orgId
					? withScene3d(model, Scene3d.Message.SettledWorldOps({ batch, result }), context)
					: step(model),
			ClickedReload: () =>
				andThen(reload(model), (current) => step(current, [RefreshServiceMap.make({})])),
			CompletedReloadSpin: ({ version }) =>
				step(version === model.refreshVersion ? { ...model, isReloading: false } : model),
			ClickedRetryFacets: () => step(model, [RetryServiceMapFacets.make({})]),
			ClickedResetTimeRange: () =>
				step(model, [
					navigateTo({
						...context.search,
						startTime: undefined,
						endTime: undefined,
						timePreset: DEFAULT_PRESET,
					}),
				]),
			PickedTimeRange: ({ patch }) => step(model, [navigateTo({ ...context.search, ...patch })]),
			RejectedTimeRange: ({ maxRangeSeconds }) =>
				step(model, [
					ShowToast.make({
						type: "error",
						title: rejectedRangeTitle(maxRangeSeconds),
						description: "",
					}),
				]),
			// "All environments" stays in the URL as `__all__`, so it sticks.
			PickedEnvironment: ({ value }) =>
				step({ ...model, isWiringOpen: false }, [
					navigateTo({ ...context.search, environment: value }),
				]),
			ClickedView: ({ view }) => step(model, [navigateTo({ ...context.search, view })]),
			ChangedWiringOpen: ({ open }) => step({ ...model, isWiringOpen: open }),
			PickedServiceTab: ({ value }) => step({ ...model, serviceTab: value }),
			CompletedFocusPerspective: () => step(model),
		}),
	)
