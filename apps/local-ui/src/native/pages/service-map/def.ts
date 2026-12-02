// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Local service map's Model, messages and reads (`LocalServiceMapPage.ts` draws it): the
 * window's services, their calls and databases, laid out as the shared map, whose Foldkit Model
 * the page keeps and folds; its drags and declutter prefs persist in this browser.
 */
import { Command, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { LoadFailure } from "@maple/views/data/load-failure"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { buildSourceGraph, type SourceGraph } from "@maple/views/service-map/map/graph"
import * as ServiceMap from "@maple/views/service-map/map/service-map"
import {
	readStored,
	saveStoredLayout,
	saveStoredPrefs,
	Snapshot,
	Stored,
	type StoredKeys,
	ViewPrefs,
} from "@maple/views/service-map/map/state"
import { Duration, Effect, Schema } from "effect"
import { HttpClient } from "effect/http"
import { AsyncResult } from "effect/reactivity"
import { resolveRange } from "../../../lib/time"
import { withParams } from "../../../page/contract"
import { NativePageProps, rangeOf } from "../../context"
import { ResolveLocalWindow, type ResolvedWindow } from "../../data/window"
import { graphRowsOf, LocalServiceMapData } from "./data"
import { fetchServiceMap } from "./fetch"

const STORED_KEYS: StoredKeys = {
	layout: "maple-local:service-map.layout",
	prefs: "maple-local:service-map.view-prefs",
}

export const LocalServiceMapModel = Schema.Struct({
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	/** Built once the rows and the stored state are both in; later rows refine it. */
	map: Schema.Option(ServiceMap.Model),
})
export type LocalServiceMapModel = typeof LocalServiceMapModel.Type

export const LocalServiceMapMessage = UiSchema.TaggedEnum({
	ClickedRefresh: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedRetry: {},
	ChangedRange: { range: Schema.String },
	ClickedWidenRange: {},
	/** The rows or the stored state settled: the map is built, or follows the new rows. */
	ReadSource: {},
	GotMapMessage: { message: ServiceMap.Message },
})
export type LocalServiceMapMessage = typeof LocalServiceMapMessage.Type

/** The map read; Refresh invalidates it. */
export const ServiceMapTag = Query.Tag("local-service-map")

export const MapArgs = {
	startTime: Schema.String,
	endTime: Schema.String,
	durationSeconds: Schema.Number,
	apiBase: Schema.String,
}

export class ReadLocalServiceMap extends Query.Service<ReadLocalServiceMap>()("local/ReadServiceMap", {
	args: MapArgs,
	success: LocalServiceMapData,
	error: LoadFailure,
	staleTime: Duration.infinity,
	tags: [ServiceMapTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			(http) => (args: Schema.Struct.Type<typeof MapArgs>) =>
				Effect.provideService(
					fetchServiceMap(
						{ startTime: args.startTime, endTime: args.endTime },
						args.durationSeconds,
						args.apiBase,
					),
					HttpClient.HttpClient,
					http,
				),
		),
	)
}

/** The map's drags and declutter prefs in this browser; undecodable entries read as the defaults. */
export class ReadLocalServiceMapStored extends Query.Service<ReadLocalServiceMapStored>()(
	"local/ReadServiceMapStored",
	{ success: Stored, staleTime: "Infinity" },
) {
	static readonly layer = this.toLayer(() => Effect.sync(() => readStored(STORED_KEYS)))
}

export class SaveServiceMapPrefs extends Command.Service<SaveServiceMapPrefs>()("local/SaveServiceMapPrefs", {
	args: { prefs: ViewPrefs },
}) {
	static readonly layer = this.toLayer(({ prefs }) => saveStoredPrefs(STORED_KEYS, prefs))
}

export class SaveServiceMapLayout extends Command.Service<SaveServiceMapLayout>()(
	"local/SaveServiceMapLayout",
	{
		args: { snapshots: Schema.Array(Snapshot) },
	},
) {
	static readonly layer = this.toLayer(({ snapshots }) => saveStoredLayout(STORED_KEYS, snapshots))
}

export class RefreshServiceMap extends Command.Service<RefreshServiceMap>()("local/RefreshServiceMap", {
	invalidates: () => [ServiceMapTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const CompleteServiceMapReloadSpin = Command.make(
	"local/CompleteServiceMapReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(RELOAD_SPIN), LocalServiceMapMessage.CompletedReloadSpin({ version })),
)

/** The window's logical length: rates divide by it, not by the clock-skew pad on the bounds. */
export const durationSecondsOf = (props: NativePageProps): number =>
	resolveRange(rangeOf(props.context)).minutes * 60

/** The flow graph and its focusable services from the rows. */
export const sourceGraphOf = (data: LocalServiceMapData, durationSeconds: number): SourceGraph =>
	buildSourceGraph({ ...graphRowsOf(data), durationSeconds })

const mapArgsOf = (props: NativePageProps, window: AsyncResult.AsyncResult<ResolvedWindow>) =>
	AsyncResult.isSuccess(window)
		? {
				...window.value.window,
				durationSeconds: durationSecondsOf(props),
				apiBase: props.context.env.apiBase,
			}
		: undefined

const settled = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
	AsyncResult.isSuccess(result) && !result.waiting ? LocalServiceMapMessage.ReadSource() : undefined

export const LocalServiceMapDef = Html.component({
	name: "LocalServiceMapPage",
	props: NativePageProps,
	model: LocalServiceMapModel,
	message: LocalServiceMapMessage,
	queries: {
		window: {
			query: ResolveLocalWindow,
			args: ({ props, model }) => ({
				range: rangeOf(props.context),
				refreshVersion: model.refreshVersion,
			}),
		},
		data: {
			query: ReadLocalServiceMap,
			args: ({ props, queries }) => mapArgsOf(props, queries.window),
			onChange: settled,
		},
		stored: { query: ReadLocalServiceMapStored, args: () => ({}), onChange: settled },
	},
})

export const paramsHash = (
	props: NativePageProps,
	updates: Readonly<Record<string, string | null>>,
): string => withParams(props.context.location, updates)

export const localServiceMapDataLayers = [
	ResolveLocalWindow.layer,
	ReadLocalServiceMap.layer,
	ReadLocalServiceMapStored.layer,
	SaveServiceMapPrefs.layer,
	SaveServiceMapLayout.layer,
	RefreshServiceMap.layer,
] as const
