// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * A routed native page: its component, the routes it owns, its props from the route and the page
 * context, and the hooks the root reads (trail, revive, source, top bar, preload). The root mounts
 * each as a keyed child (`root/pages.ts`); `Outbox` and `Inbox` are its channels to the root.
 */
import { Component, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Array as Arr, Option, Schema } from "effect"
import type { Resources } from "../platform/resources"
import { AppRoute, type RouteTag } from "../route"
import type { BreadcrumbEntry } from "./breadcrumb"
import type { NativePageEnvelope } from "./context"
import type { Inbox, IslandEvent, Outbox } from "./outbox"
import type { Query } from "effect/ui"
import type { NativePreload } from "./queries/define"
import { makePageHost, type NativePageEntry } from "./root/pages"
// Dev only (its body sits behind `import.meta.hot`): keeps native pages' state across reloads.
import "./hot"

type RouteOf<Tags extends RouteTag> = Extract<AppRoute, { readonly _tag: Tags }>

export type IslandServices = Resources | Outbox | Inbox

/** A routed Effect UI page as `BrowserHost.mountEffect` takes it, with `Props` and the island's services. */
type NativePageComponent<Name extends string, Props, Model, Msg, Events> = Component.Component<
	Name,
	Props,
	Model,
	Msg,
	Events,
	IslandServices,
	Html.Elements
>

/** A page's top bar actions: a component of their own, needing nothing the page does not give it. */
type NativeTopbarComponent<Name extends string, Props, Model, Msg, Events> = Component.Component<
	Name,
	Props,
	Model,
	Msg,
	Events,
	never,
	Html.Elements
>

/** A page's top bar actions as the root draws them. */
export interface NativeTopbar {
	/** The native root draws them as a child: the props JSON decoded, their events handed on. */
	readonly render: <M>(
		h: Html.H<M>,
		key: string,
		json: string,
		/** The page hears them as `EmittedTopbar`. */
		onEmit: (event: IslandEvent) => M,
	) => View.Content<M> | null
}

/**
 * A page's top bar actions: `component` draws them from the props the page reports with
 * `reportTopbar(propsSchema, props)`, and its events reach the page as `topbar` events.
 *
 * The widget editor (`native/pages/dashboards/widget`) draws its Cancel and Apply this way.
 */
export const nativeTopbar = <Name extends string, Props, Model, Msg, Events>(
	component: NativeTopbarComponent<Name, Props, Model, Msg, Events>,
	propsSchema: Schema.Codec<Props, unknown>,
): NativeTopbar => ({
	render: (h, key, json, onEmit) =>
		Option.match(Schema.decodeOption(Schema.fromJsonString(propsSchema))(json), {
			onNone: () => null,
			onSome: (props) =>
				component(h, {
					key,
					props,
					onEmit: (event: Events) => onEmit({ _tag: "EmittedTopbar", event }),
				}),
		}),
})

export interface NativePageSpec<Tags extends RouteTag, Props> {
	readonly routes: ReadonlyArray<Tags>
	/** The instance survives a navigation while this stays equal (default: the route tag). */
	readonly key?: (route: RouteOf<Tags>) => string
	/** The page's props: its route fields over `envelope` (the page context and media flags). */
	readonly props: (route: RouteOf<Tags>, envelope: NativePageEnvelope) => Props
	/** The props' Schema (the component's own, built with `nativePageProps`). */
	readonly propsSchema: Schema.Codec<Props, unknown>
	/** The trail before the page reports its own. */
	readonly breadcrumbs: ReadonlyArray<BreadcrumbEntry>
	/** Back finds the page as it was left: its root stays alive while parked (`Revived` on return). */
	readonly isRevivable?: boolean
	/** The page reports a data source with `reportSource`, so the root reads the sources on entry. */
	readonly hasSource?: boolean
	/** Controls in the shell's top bar (`nativeTopbar`), drawn from props the page reports. */
	readonly topbar?: NativeTopbar
	/** Reads warmed on link intent, built with `preloadQuery` under the page's own args. */
	readonly preload?: (
		route: RouteOf<Tags>,
		envelope: NativePageEnvelope,
		nowMs: number,
	) => ReadonlyArray<NativePreload<Resources | Query.Cache>>
}

/** A routed page: `native` is the entry the root mounts. */
export const defineNativePage = <
	const Id extends string,
	Tags extends RouteTag,
	Name extends string,
	Props,
	Model,
	Msg,
	Events,
>(
	id: Id,
	// The component's own Model, messages and events are its business; only its props are ours.
	component: NativePageComponent<Name, Props, Model, Msg, Events>,
	spec: NativePageSpec<Tags, Props>,
) => {
	const ownsRoute = (route: AppRoute): route is RouteOf<Tags> =>
		Arr.some(spec.routes, (tag) => tag === route._tag)
	const keyOf = (route: RouteOf<Tags>) => (spec.key ? spec.key(route) : route._tag)
	const topbar = spec.topbar
	const Host = makePageHost(id, component, spec.propsSchema)
	const native: NativePageEntry = {
		id,
		routes: spec.routes,
		keyOf: (route) => (ownsRoute(route) ? Option.some(keyOf(route)) : Option.none()),
		breadcrumbs: spec.breadcrumbs,
		isRevivable: spec.isRevivable === true,
		hasSource: spec.hasSource === true,
		preload: (route, envelope, nowMs) =>
			ownsRoute(route) ? (spec.preload?.(route, envelope, nowMs) ?? []) : [],
		view: (h, islandKey, route, envelope) =>
			ownsRoute(route)
				? Host(h, { key: islandKey, props: { islandKey, page: spec.props(route, envelope) } })
				: null,
		bind: (islandKey, route, envelope) =>
			ownsRoute(route)
				? Component.child(Host, {
						key: islandKey,
						props: { islandKey, page: spec.props(route, envelope) },
					})
				: null,
		topbar: (h, islandKey, json, onEmit) =>
			topbar === undefined ? null : topbar.render(h, `${islandKey}:topbar`, json, onEmit),
	}
	return { id, native }
}
