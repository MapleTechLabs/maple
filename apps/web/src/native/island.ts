// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The island adapter: a routed page written in Effect UI, mounted inside the Foldkit root as if it
 * were a Foldkit page. The root keeps the route, the session, the shell, toasts and modals; the
 * native page gets its route, the whole page context and the media flags as props, reports
 * through its `Outbox` and hears the root through its `Inbox`. Removed at the root swap. The
 * design is in `docs/effect-ui-migration.md` ("Island contract").
 */
import type { Component, Renderer, View } from "@effect/ui"
import { BrowserHost, type Html } from "@effect/ui/html"
import {
	Array as Arr,
	type Context,
	Deferred,
	Effect,
	Exit,
	Layer,
	Option,
	PubSub,
	Queue,
	Schema,
	Scope,
	Stream,
} from "effect"
import { Command, Mount, Submodel } from "foldkit"
import type { HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import { NATIVE_FILTER_RAIL_ATTRIBUTE, NATIVE_RIGHT_RAIL_ATTRIBUTE } from "@maple/views/ui/page-rails"
import type { Resources } from "../platform/resources"
import { nativeTelemetry } from "../platform/telemetry"
import { AppRoute, type RouteTag } from "../route"
import type { BreadcrumbEntry } from "../shell"
import { definePage, PageOutMessage, type PageSpec, type PageViewInputs } from "../page/contract"
import { DESKTOP_MEDIA, mediaFlagsOf, type NativePageEnvelope, openRailOf, toNativeContext } from "./context"
import { IslandOwner, LiveIslands } from "./live-islands"
import {
	Breadcrumb,
	Inbox,
	IslandEvent,
	IslandReport,
	NO_RAILS,
	type NativeToast,
	Outbox,
	PageRails,
	SourceRef,
} from "./outbox"
import type { NativePreload } from "./queries/define"
import { makePageHost, type NativePageEntry } from "./root/pages"
// Dev only (its body sits behind `import.meta.hot`): keeps native pages' state across reloads.
import "./hot"

type RouteOf<Tags extends RouteTag> = Extract<AppRoute, { readonly _tag: Tags }>

/** The island element's attribute holding the page's props as JSON; a change reaches `setProps`. */
const PROPS_ATTRIBUTE = "data-native-props"

/**
 * How the island's element starts: `fresh` builds a new root, `revive` takes the parked one and
 * tells it so, `attach` takes the live one (its element was drawn again, as when the layout moves
 * the page between positions).
 */
const MountMode = Schema.Literals(["fresh", "revive", "attach"])

const IslandModel = Schema.Struct({
	/** Names the island in `LiveIslands`: page id, route key and org. */
	islandKey: Schema.String,
	route: AppRoute,
	mode: MountMode,
	breadcrumbs: Schema.Array(Breadcrumb),
	isBlocking: Schema.Boolean,
	source: Schema.NullOr(SourceRef),
	/** The top bar actions' props as JSON, as the page encoded them; `null` until it reports them. */
	topbar: Schema.NullOr(Schema.String),
	/** The rails the page reported: below `lg` the island element marks them for the shell. */
	rails: PageRails,
})
type IslandModel = typeof IslandModel.Type

const IslandMessage = defineMessageUnion({
	Reported: { report: IslandReport },
	MountedIsland: {},
	ClickedToastAction: { actionId: Schema.String },
	CapturedResources: {},
	DeliveredIslandEvent: {},
	PreloadedRead: {},
})
type IslandMessage = typeof IslandMessage.Type
type IslandPageSpec<Tags extends RouteTag> = PageSpec<Tags, IslandModel, IslandMessage>
/** What the island's mount sends. */
const IslandMountMessage = Schema.Union([IslandMessage.Reported, IslandMessage.MountedIsland])
type IslandMountMessage = typeof IslandMountMessage.Type

/** The app's one `Resources` context, which Foldkit builds: islands share its caches and batchers. */
const resources = Deferred.makeUnsafe<Context.Context<Resources>>()

const CaptureResources = Command.define("CaptureNativeResources", {
	messages: [IslandMessage.CapturedResources],
	execute: Effect.gen(function* () {
		const context = yield* Effect.context<Resources>()
		yield* Deferred.succeed(resources, context)
		return IslandMessage.CapturedResources()
	}),
})

/** One live Effect UI root, shown or parked. */
interface LiveIsland {
	/** Hands the root the props in the island element's attribute, when they changed. */
	readonly setProps: (json: string) => void
	/** The root's own element, moved between the island elements that show it. */
	readonly container: globalThis.Element
	readonly inbox: PubSub.PubSub<IslandEvent>
	/** Where the page's reports go: the showing element's Foldkit stream, or nowhere while parked. */
	readonly sink: { current: (report: IslandReport) => void }
	readonly close: Effect.Effect<void>
}

const live = new LiveIslands<LiveIsland>()

const closeAll = (islands: ReadonlyArray<LiveIsland>) => Effect.forEach(islands, (island) => island.close)

const dropReport = (_report: IslandReport) => undefined

/** Tells the page something; dropped when its island is gone. */
const DeliverToIsland = Command.define("DeliverToNativeIsland", {
	args: { islandKey: Schema.String, event: IslandEvent },
	messages: [IslandMessage.DeliveredIslandEvent],
	execute: ({ islandKey, event }) =>
		Effect.as(
			Option.match(Option.fromUndefinedOr(live.get(islandKey)), {
				onNone: () => Effect.void,
				onSome: (island) => PubSub.publish(island.inbox, event),
			}),
			IslandMessage.DeliveredIslandEvent(),
		),
})

/**
 * A preload as the root runs it: a Command whose `args.key` is the read's request key, so the root
 * holds the key (`page/preload.ts`) and the page's first fetch joins or reuses that read.
 */
const preloadCommand = (preload: NativePreload<Resources>) =>
	Command.define("PreloadNativeRead", {
		args: { key: Schema.String },
		messages: [IslandMessage.PreloadedRead],
		execute: () => Effect.as(preload.run, IslandMessage.PreloadedRead()),
	})({ key: preload.key })

/** Calls `onChange` with the attribute's value whenever it changes, for the scope's life. */
const watchProps = (element: globalThis.Element, onChange: (json: string) => void) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const observer = new MutationObserver(() => onChange(element.getAttribute(PROPS_ATTRIBUTE) ?? ""))
			observer.observe(element, { attributes: true, attributeFilter: [PROPS_ATTRIBUTE] })
			return observer
		}),
		(observer) => Effect.sync(() => observer.disconnect()),
	)

/** A props setter over JSON, skipping a value equal to the last one. */
const jsonProps = <Props>(
	propsSchema: Schema.Codec<Props, unknown>,
	initial: string,
	set: (props: Props) => void,
) => {
	const decode = Schema.decodeOption(Schema.fromJsonString(propsSchema))
	let last = initial
	return (json: string) => {
		if (json === last) return
		last = json
		Option.map(decode(json), set)
	}
}

/** What the native page component needs from the island: the app's resources and its two channels. */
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

/** Mounts the top bar actions on an element; the result hands them new props as JSON. */
export interface NativeTopbar {
	/** The native root draws them as a child: the props JSON decoded, their events handed on. */
	readonly render: <M>(
		h: Html.H<M>,
		key: string,
		json: string,
		/** The page hears them as `EmittedTopbar`. */
		onEmit: (event: IslandEvent) => M,
	) => View.Content<M> | null
	readonly mount: (
		element: globalThis.Element,
		key: string,
		initialJson: string,
		/** Hands one of the component's events to the page's inbox. */
		publish: (event: IslandEvent) => void,
	) => Effect.Effect<(json: string) => void, never, Scope.Scope>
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
	mount: (element, key, initialJson, publish) =>
		Effect.gen(function* () {
			// oxlint-disable-next-line maple/no-effect-or-die -- the page encoded these props with this Schema
			const props = yield* Effect.orDie(
				Schema.decodeEffect(Schema.fromJsonString(propsSchema))(initialJson),
			)
			const root = yield* BrowserHost.mountEffect(component, Effect.succeed(props), element, {
				head: false,
				key,
				onEmit: (event: Events) => publish({ _tag: "EmittedTopbar", event }),
			})
			return jsonProps(propsSchema, initialJson, root.setProps)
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
	/** Reads warmed on link intent, built with `cachedRead(...).preload` under the page's own args. */
	readonly preload?: (
		route: RouteOf<Tags>,
		envelope: NativePageEnvelope,
		nowMs: number,
	) => ReadonlyArray<NativePreload<Resources>>
}

/** The props as the island element carries them; empty if they do not encode (never, for valid props). */
export const islandPropsJson = <Tags extends RouteTag, Props>(
	spec: NativePageSpec<Tags, Props>,
	route: RouteOf<Tags>,
	inputs: PageViewInputs,
): string =>
	Option.getOrElse(
		Schema.encodeOption(Schema.fromJsonString(spec.propsSchema))(
			spec.props(route, {
				context: toNativeContext(inputs.context),
				media: mediaFlagsOf(inputs),
				...openRailOf(inputs),
			}),
		),
		() => "",
	)

/** A toast report as the root's request: its action button sends the action id back here. */
const toastRequest = ({ action, ...toast }: NativeToast): PageOutMessage =>
	PageOutMessage.RequestedToast({
		...toast,
		// The root reads no action and a `null` one alike: no page button.
		action:
			action === undefined || action === null
				? null
				: {
						label: action.label,
						message: IslandMessage.ClickedToastAction({ actionId: action.actionId }),
					},
	})

/** What the island does with one report of its page. */
const reported = (model: IslandModel, report: IslandReport) => {
	switch (report._tag) {
		case "Request":
			return { model, outMessage: report.out }
		case "Toast":
			return { model, outMessage: toastRequest(report.toast) }
		case "Leave":
			// The guard drops first, so the root does not hold this navigation again.
			return {
				model: { ...model, isBlocking: false },
				outMessage: PageOutMessage.RequestedNavigation({
					url: report.url,
					isReplace: report.isReplace,
				}),
			}
		case "Breadcrumbs":
			return { model: { ...model, breadcrumbs: report.entries } }
		case "Blocking":
			return {
				model:
					model.isBlocking === report.isBlocking
						? model
						: { ...model, isBlocking: report.isBlocking },
			}
		case "Source":
			return { model: { ...model, source: report.source } }
		case "Topbar":
			return { model: { ...model, topbar: report.json } }
		case "Rails":
			return { model: { ...model, rails: report.rails } }
	}
}

/**
 * Below `lg`, the page's rails as the shell's rail lifter reads them (`splitPageRails`): it shows a
 * trigger for each and leaves the sheet to the page. Above `lg` the element carries none, so the
 * desktop markup does not change.
 */
const railMarkers = (h: HtmlBuilder<IslandMessage>, rails: PageRails, isBelowLg: boolean) =>
	isBelowLg
		? [
				...(rails.filters === null
					? []
					: [h.Attribute(NATIVE_FILTER_RAIL_ATTRIBUTE, rails.filters.label ?? "")]),
				...(rails.right ? [h.Attribute(NATIVE_RIGHT_RAIL_ATTRIBUTE, "")] : []),
			]
		: []

/**
 * Registers an Effect UI page with the Foldkit root under `id`. Its requests become the root's
 * `PageOutMessage`s, its chrome reports fill the page hooks, and the root's events reach it.
 */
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
	const isRevivable = spec.isRevivable === true

	/** A new root for the page on its own container, registered under `islandKey`. */
	const buildIsland = (
		context: Context.Context<Resources>,
		element: globalThis.Element,
		islandKey: string,
		orgId: string,
		owner: IslandOwner,
		report: (value: IslandReport) => void,
	) =>
		Effect.gen(function* () {
			const scope = yield* Scope.make()
			const container = element.ownerDocument.createElement("div")
			container.className = "contents"
			// In the document before the root renders, so the page's own mounts measure a live node.
			element.appendChild(container)
			const inbox = yield* PubSub.unbounded<IslandEvent>()
			const sink = { current: report }
			const initial = element.getAttribute(PROPS_ATTRIBUTE) ?? ""
			// oxlint-disable-next-line maple/no-effect-or-die -- the view encoded these props from typed values
			const props = yield* Effect.orDie(
				Schema.decodeEffect(Schema.fromJsonString(spec.propsSchema))(initial),
			)
			const root: Renderer.Root<Model, Msg, Props> = yield* BrowserHost.mountEffect(
				component,
				Effect.succeed(props),
				container,
				{ head: false, key: islandKey },
			).pipe(
				Effect.provide([
					Layer.succeedContext(context),
					Outbox.make((value) => sink.current(value)),
					Inbox.fromPubSub(inbox),
					// Over the app's tracer: native pages report like Foldkit pages (`maple.effect_ui.*`).
					nativeTelemetry,
				]),
				Scope.provide(scope),
			)
			const created: LiveIsland = {
				setProps: jsonProps(spec.propsSchema, initial, root.setProps),
				container,
				inbox,
				sink,
				close: Effect.andThen(
					Scope.close(scope, Exit.void),
					Effect.sync(() => container.remove()),
				),
			}
			yield* closeAll(live.add(islandKey, orgId, created, owner))
			return created
		})

	const RunIsland = Mount.defineStream(`RunNativePage:${id}`, {
		args: { islandKey: Schema.String, orgId: Schema.String, mode: MountMode },
		messages: [IslandMessage.Reported, IslandMessage.MountedIsland],
		execute: ({ element, islandKey, orgId, mode }) =>
			Stream.callback<IslandMountMessage>((queue) =>
				Effect.gen(function* () {
					const owner = new IslandOwner()
					const report = (value: IslandReport) =>
						Queue.offerUnsafe(queue, IslandMessage.Reported({ report: value }))
					const propsJson = () => element.getAttribute(PROPS_ATTRIBUTE) ?? ""

					const context = yield* Deferred.await(resources)
					// Taking or building the root and arranging its release happen together, so an
					// interrupted mount never leaves a root that nothing releases.
					const [island, taken] = yield* Effect.acquireRelease(
						Effect.suspend((): Effect.Effect<readonly [LiveIsland, boolean]> => {
							const found = mode === "fresh" ? undefined : live.take(islandKey, owner)
							return found === undefined
								? Effect.map(
										buildIsland(context, element, islandKey, orgId, owner, report),
										(built) => [built, false] as const,
									)
								: Effect.succeed([found, true] as const)
						}),
						([shown]) =>
							Effect.gen(function* () {
								shown.sink.current = dropReport
								const closing = live.release(islandKey, owner, isRevivable)
								// Parked: its nodes leave the document until a revive shows them again.
								if (live.isParked(islandKey)) shown.container.remove()
								yield* closeAll(closing)
							}),
					)
					island.sink.current = report
					if (taken) {
						element.appendChild(island.container)
						island.setProps(propsJson())
					}
					if (mode === "revive" && taken) yield* PubSub.publish(island.inbox, { _tag: "Revived" })
					yield* watchProps(element, island.setProps)
					if (mode !== "attach") Queue.offerUnsafe(queue, IslandMessage.MountedIsland())
					return yield* Effect.never
				}),
			),
	})

	const topbar = spec.topbar
	const RunTopbar = Mount.defineStream(`RunNativeTopbar:${id}`, {
		args: { islandKey: Schema.String },
		// Never sent: the top bar's events go to the page's inbox.
		messages: [IslandMessage.DeliveredIslandEvent],
		execute: ({ element, islandKey }) =>
			topbar === undefined
				? Stream.empty
				: Stream.fromEffectDrain(
						Effect.scoped(
							Effect.gen(function* () {
								const setProps = yield* topbar.mount(
									element,
									`${islandKey}:topbar`,
									element.getAttribute(PROPS_ATTRIBUTE) ?? "",
									(event) =>
										Option.map(Option.fromUndefinedOr(live.get(islandKey)), (island) =>
											PubSub.publishUnsafe(island.inbox, event),
										),
								)
								yield* watchProps(element, setProps)
								return yield* Effect.never
							}),
						),
					),
	})

	const ownsRoute = (route: AppRoute): route is RouteOf<Tags> =>
		Arr.some(spec.routes, (tag) => tag === route._tag)
	const keyOf = (route: RouteOf<Tags>) => (spec.key ? spec.key(route) : route._tag)
	const deliver = (model: IslandModel, event: IslandEvent) => ({
		model,
		commands: [DeliverToIsland({ islandKey: model.islandKey, event })],
	})

	/** The hooks only some native pages fill: a hook the root sees declared changes what it does. */
	const hooks: { -readonly [K in "revive" | "source" | "topbarActions"]?: IslandPageSpec<Tags>[K] } = {}
	if (isRevivable)
		hooks.revive = (model, route) => ({ model: { ...model, route, mode: "revive" as const } })
	if (spec.hasSource === true) hooks.source = (model) => model.source
	if (topbar !== undefined)
		hooks.topbarActions = Submodel.defineView<IslandModel, IslandMessage, PageViewInputs>(
			(model, _inputs, h) =>
				model.topbar === null
					? h.empty
					: h.div(
							[
								h.Class("contents"),
								h.DataAttribute("native-topbar", id),
								h.DataAttribute("native-props", model.topbar),
								h.OnMount(RunTopbar({ islandKey: model.islandKey })),
							],
							[],
						),
		)

	const Host = makePageHost(id, component, spec.propsSchema)
	const native: NativePageEntry = {
		id,
		routes: spec.routes,
		keyOf: (route) => (ownsRoute(route) ? Option.some(keyOf(route)) : Option.none()),
		breadcrumbs: spec.breadcrumbs,
		isRevivable,
		hasSource: spec.hasSource === true,
		preload: (route, envelope, nowMs) =>
			ownsRoute(route) ? (spec.preload?.(route, envelope, nowMs) ?? []) : [],
		view: (h, islandKey, route, envelope) =>
			ownsRoute(route)
				? Host(h, { key: islandKey, props: { islandKey, page: spec.props(route, envelope) } })
				: null,
		topbar: (h, islandKey, json, onEmit) =>
			topbar === undefined ? null : topbar.render(h, `${islandKey}:topbar`, json, onEmit),
	}

	const foldkitPage = definePage(
		id,
		{ Model: IslandModel, Message: IslandMessage },
		{
			routes: spec.routes,
			...(spec.key === undefined ? undefined : { key: spec.key }),
			// A page without preloads warms nothing: no Command, so no key is held. A preload runs before
			// any view, so it reads the page at desktop media flags.
			preload: (route, context, nowMs) =>
				Arr.map(
					spec.preload?.(
						route,
						{ context: toNativeContext(context), media: DESKTOP_MEDIA },
						nowMs,
					) ?? [],
					preloadCommand,
				),
			init: (route, context) => ({
				model: {
					islandKey: `${id}|${keyOf(route)}|${context.orgId}`,
					route,
					mode: "fresh" as const,
					breadcrumbs: spec.breadcrumbs,
					isBlocking: false,
					source: null,
					topbar: null,
					rails: NO_RAILS,
				},
				commands: [CaptureResources()],
			}),
			update: (model, message) =>
				IslandMessage.match(message, {
					Reported: ({ report }) => reported(model, report),
					MountedIsland: () => ({
						model: model.mode === "attach" ? model : { ...model, mode: "attach" as const },
					}),
					ClickedToastAction: ({ actionId }) =>
						deliver(model, { _tag: "ClickedToastAction", actionId }),
					CapturedResources: () => ({ model }),
					DeliveredIslandEvent: () => ({ model }),
					PreloadedRead: () => ({ model }),
				}),
			// The view hands the new route and context to the island through its props attribute.
			routeChanged: (model, route) => ({ model: { ...model, route } }),
			infraSurfacesSettled: (model) => deliver(model, { _tag: "SettledInfraSurfaces" }),
			isBlockingNavigation: (model) => model.isBlocking,
			blockedNavigation: (model, url) => deliver(model, { _tag: "BlockedNavigation", url }),
			view: Submodel.defineView<IslandModel, IslandMessage, PageViewInputs>((model, inputs, h) =>
				ownsRoute(model.route)
					? h.div(
							[
								h.Class("contents"),
								h.DataAttribute("native-page", id),
								h.DataAttribute("native-props", islandPropsJson(spec, model.route, inputs)),
								...railMarkers(h, model.rails, inputs.isBelowLg === true),
								h.OnMount(
									RunIsland({
										islandKey: model.islandKey,
										orgId: inputs.context.orgId,
										mode: model.mode,
									}),
								),
							],
							[],
						)
					: h.empty,
			),
			...hooks,
			breadcrumbs: (model) => model.breadcrumbs,
		},
	)
	return Object.assign(foldkitPage, { native })
}
