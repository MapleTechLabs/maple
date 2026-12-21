/**
 * Pages in the native root: every registered page is a keyed child of the root, wrapped in a small
 * host whose `Component.provide` gives that instance its `Outbox` and `Inbox` over the root's one
 * `PageChannels`. Every page shares the root's query cache; no Mount, no props attribute.
 */
import { Component, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { Array as Arr, Context, Effect, Layer, Option, PubSub, Schema, Stream } from "effect"
import type { Resources } from "../platform/resources"
import type { AppRoute, RouteTag } from "../route"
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

/** A single lazily imported value with deduplicated `load()` and synchronous `peek()` once loaded. */
export interface LazyModule<A> {
	/** Loads the module once; concurrent callers share the in-flight promise, failures retry cleanly. */
	readonly load: () => Promise<A>
	/** Synchronous read once loaded; `undefined` before resolution. */
	readonly peek: () => A | undefined
}

export const lazyModule = <A>(importer: () => Promise<A>): LazyModule<A> => {
	let resolved: A | undefined
	let inflight: Promise<A> | undefined
	const load = (): Promise<A> => {
		if (resolved !== undefined) return Promise.resolve(resolved)
		if (inflight !== undefined) return inflight
		const pending = importer().then(
			(loaded) => {
				resolved = loaded
				inflight = undefined
				return loaded
			},
			(error: unknown) => {
				inflight = undefined
				return Promise.reject(error instanceof Error ? error : new Error(String(error)))
			},
		)
		inflight = pending
		return pending
	}
	return { load, peek: () => resolved }
}

/** A lazily loaded page (or group of pages sharing one chunk), resolved via dynamic `import()`. */
export interface LazyPageEntry extends LazyModule<ReadonlyArray<NativePageEntry>> {
	readonly _tag: "Lazy"
	readonly routes: ReadonlyArray<RouteTag>
}

/** Either an eagerly registered page or a lazy route chunk. */
export type PageEntry = NativePageEntry | LazyPageEntry

export const isLazyPageEntry = (entry: PageEntry): entry is LazyPageEntry =>
	"_tag" in entry && entry._tag === "Lazy"

/** Registers a lazy chunk that yields multiple `NativePageEntry` values from one section or module. */
export const lazyPages = (
	routes: ReadonlyArray<RouteTag>,
	importer: () => Promise<ReadonlyArray<NativePageEntry>>,
): LazyPageEntry => {
	const mod = lazyModule(importer)
	return {
		_tag: "Lazy",
		routes,
		load: mod.load,
		peek: mod.peek,
	}
}

/** Registers a lazy chunk that yields a single `NativePageEntry`. */
export const lazyPage = (
	routes: ReadonlyArray<RouteTag>,
	importer: () => Promise<NativePageEntry>,
): LazyPageEntry => lazyPages(routes, async () => [await importer()])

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

/** The loaded entry of the page owning `route`, and its instance key. */
export const entryFor = (
	entries: ReadonlyArray<PageEntry>,
	route: AppRoute,
): Option.Option<readonly [NativePageEntry, string]> =>
	Arr.findFirst(entries, (entry) => {
		if (isLazyPageEntry(entry)) {
			if (!Arr.contains(entry.routes, route._tag)) return Option.none()
			const loaded = entry.peek()
			if (loaded === undefined) return Option.none()
			return Arr.findFirst(loaded, (page) =>
				Option.map(page.keyOf(route), (key) => [page, key] as const),
			)
		}
		return Option.map(entry.keyOf(route), (key) => [entry, key] as const)
	})

/** An unloaded lazy entry owning `route`, if any. */
export const lazyEntryFor = (
	entries: ReadonlyArray<PageEntry>,
	route: AppRoute,
): Option.Option<LazyPageEntry> =>
	Arr.findFirst(entries, (entry) =>
		isLazyPageEntry(entry) && entry.peek() === undefined && Arr.contains(entry.routes, route._tag)
			? Option.some(entry)
			: Option.none(),
	)

/** A loaded entry by its page `id`. */
export const entryById = (entries: ReadonlyArray<PageEntry>, id: string): Option.Option<NativePageEntry> =>
	Arr.findFirst(entries, (entry) => {
		if (isLazyPageEntry(entry)) {
			const loaded = entry.peek()
			if (loaded === undefined) return Option.none()
			return Arr.findFirst(loaded, (page) => (page.id === id ? Option.some(page) : Option.none()))
		}
		return entry.id === id ? Option.some(entry) : Option.none()
	})
