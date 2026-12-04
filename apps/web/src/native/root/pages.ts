// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Pages in the native root: every registered page is a keyed child of the root, wrapped in a small
 * host whose `Component.provide` gives that instance its `Outbox` and `Inbox` over the root's one
 * `PageChannels`. Every page shares the root's query cache; no Mount, no props attribute.
 */
import { Component, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { Array as Arr, Context, Effect, Layer, Option, PubSub, Schema, Stream } from "effect"
import type { Resources } from "../../platform/resources"
import type { AppRoute, RouteTag } from "../../route"
import type { BreadcrumbEntry } from "../breadcrumb"
import type { NativePageEnvelope } from "../context"
import { Inbox, type IslandEvent, type IslandReport, Outbox } from "../outbox"
import type { Query } from "effect/ui"
import type { NativePreload } from "../queries/define"

/** A report from the page instance named `islandKey`. */
export interface PageReport {
	readonly islandKey: string
	readonly report: IslandReport
}

/** The root's two channels with every page it hosts: the pages' reports up, the root's events down. */
export class PageChannels extends Context.Service<
	PageChannels,
	{
		readonly report: (islandKey: string, report: IslandReport) => Effect.Effect<void>
		readonly reports: Stream.Stream<PageReport>
		readonly publish: (islandKey: string, event: IslandEvent) => Effect.Effect<void>
		readonly events: (islandKey: string) => Stream.Stream<IslandEvent>
	}
>()("@maple/web/native/PageChannels") {
	static readonly layer = Layer.effect(
		PageChannels,
		Effect.gen(function* () {
			const reports = yield* PubSub.unbounded<PageReport>()
			const events = yield* PubSub.unbounded<{
				readonly islandKey: string
				readonly event: IslandEvent
			}>()
			return {
				report: (islandKey, report) => Effect.asVoid(PubSub.publish(reports, { islandKey, report })),
				reports: Stream.fromPubSub(reports),
				publish: (islandKey, event) => Effect.asVoid(PubSub.publish(events, { islandKey, event })),
				events: (islandKey) =>
					Stream.fromPubSub(events).pipe(
						Stream.filter((delivered) => delivered.islandKey === islandKey),
						Stream.map((delivered) => delivered.event),
					),
			}
		}),
	)
}

/** One instance's `Outbox` and `Inbox`, over the root's channels. */
export const pageChannelsLayer = (islandKey: string): Layer.Layer<Outbox | Inbox, never, PageChannels> =>
	Layer.mergeAll(
		Layer.effect(
			Outbox,
			Effect.map(Effect.service(PageChannels), (channels) => ({
				report: (report: IslandReport) => channels.report(islandKey, report),
			})),
		),
		Layer.effect(
			Inbox,
			Effect.map(Effect.service(PageChannels), (channels) => ({ events: channels.events(islandKey) })),
		),
	)

/** What a hosted page needs from the root: the app's resources and the channels. */
export type HostedServices = Resources | PageChannels

/** A page as the native root mounts it: every type of its own is closed over. */
export interface NativePageEntry {
	readonly id: string
	readonly routes: ReadonlyArray<RouteTag>
	/** The instance key for a route it owns, else none. */
	readonly keyOf: (route: AppRoute) => Option.Option<string>
	readonly breadcrumbs: ReadonlyArray<BreadcrumbEntry>
	readonly isRevivable: boolean
	readonly hasSource: boolean
	readonly preload: (
		route: AppRoute,
		envelope: NativePageEnvelope,
		nowMs: number,
	) => ReadonlyArray<NativePreload<Resources | Query.Cache>>
	/** The page for `route` under `islandKey`; nothing for a route it does not own. */
	readonly view: <M>(
		h: Html.H<M>,
		islandKey: string,
		route: AppRoute,
		envelope: NativePageEnvelope,
	) => View.Content<M, HostedServices> | null
	/**
	 * The page under `islandKey` bound to the root for `route`, so it keeps its Model, queries and
	 * Commands while the view leaves it out (parked); nothing for a route it does not own.
	 */
	readonly bind: (
		islandKey: string,
		route: AppRoute,
		envelope: NativePageEnvelope,
	) => Component.Bound<never, HostedServices> | null
	/** Its top bar actions from the props JSON it reported, their events handed to `onEmit`. */
	readonly topbar: <M>(
		h: Html.H<M>,
		islandKey: string,
		json: string,
		onEmit: (event: IslandEvent) => M,
	) => View.Content<M> | null
}

/** The host for one page: its props are the instance key and the page's own props. */
export const makePageHost = <Name extends string, Props, Model, Msg, Events>(
	id: string,
	component: Component.Component<
		Name,
		Props,
		Model,
		Msg,
		Events,
		Resources | Outbox | Inbox,
		Html.Elements
	>,
	propsSchema: Schema.Codec<Props, unknown>,
) => {
	const HostDef = Html.component({
		name: `NativePageHost:${id}`,
		props: Schema.Struct({ islandKey: Schema.String, page: propsSchema }),
		model: Schema.Struct({}),
		message: Schema.Never,
	})
	const Host = HostDef.make({
		init: () => ({}),
		update: ($) => $.model,
		view: (h) => component(h, { key: h.props.islandKey, props: h.props.page }),
	})
	return Component.provide(Host, (props) => pageChannelsLayer(props.islandKey))
}

/** The entry of the page owning `route`, and its instance key. */
export const entryFor = (
	entries: ReadonlyArray<NativePageEntry>,
	route: AppRoute,
): Option.Option<readonly [NativePageEntry, string]> =>
	Arr.findFirst(entries, (entry) => Option.map(entry.keyOf(route), (key) => [entry, key] as const))
