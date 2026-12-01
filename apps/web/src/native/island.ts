// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The island adapter: a routed page written in Effect UI, mounted inside the Foldkit root as if it
 * were a Foldkit page. The root keeps the route, the session, the shell, toasts and modals; the
 * native page gets its route and context as props and reports through its `Outbox`. Removed at
 * the root swap, when the Effect UI root mounts pages itself.
 */
import { BrowserHost, type Html } from "@effect/ui/html"
import { Array as Arr, type Context, Deferred, Effect, Layer, Queue, Schema, Stream } from "effect"
import { Command, Mount, Submodel } from "foldkit"
import { defineMessageUnion } from "foldkit/message"
import type { Resources } from "../platform/resources"
import { nativeTelemetry } from "../platform/telemetry"
import { AppRoute, type RouteTag } from "../route"
import type { BreadcrumbEntry } from "../shell"
import { definePage, type PageContext, PageOutMessage, type PageViewInputs } from "../page/contract"
import { beginIsland, pushIslandProps, registerIsland } from "./island-roots"
import { Outbox } from "./outbox"
import type { NativePreload } from "./queries/define"
// Dev only (its body sits behind `import.meta.hot`): keeps native pages' state across reloads.
import "./hot"

type RouteOf<Tags extends RouteTag> = Extract<AppRoute, { readonly _tag: Tags }>

const Breadcrumb = Schema.Struct({
	label: Schema.String,
	href: Schema.optionalKey(Schema.String),
	isPageHeading: Schema.optionalKey(Schema.Boolean),
})

/** The wrapper's Model: the props the island was last handed, and the trail it reported. */
const islandModel = <Props>(props: Schema.Codec<Props>) =>
	Schema.Struct({
		/** Names the mounted island, so new props reach it. */
		islandKey: Schema.String,
		/** The route the props were read from, so a context change can read them again. */
		route: AppRoute,
		props,
		breadcrumbs: Schema.Array(Breadcrumb),
	})

const IslandMessage = defineMessageUnion({
	ReportedBreadcrumbs: { entries: Schema.Array(Breadcrumb) },
	ReportedRequest: { out: PageOutMessage },
	CapturedResources: {},
	PushedProps: {},
	PreloadedRead: {},
})
type IslandMessage = typeof IslandMessage.Type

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

export const PushProps = Command.define("PushNativeProps", {
	args: { islandKey: Schema.String, props: Schema.Unknown },
	messages: [IslandMessage.PushedProps],
	execute: ({ islandKey, props }) =>
		Effect.sync(() => {
			pushIslandProps(islandKey, props)
			return IslandMessage.PushedProps()
		}),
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

/** What the native page component needs from the island: the app's resources and its outbox. */
export type IslandServices = Resources | Outbox

/** A routed Effect UI page as `BrowserHost.mountEffect` takes it, with `Props` and the island's services. */
type NativePageComponent<Name extends string, Props, Model, Msg, Events> = Parameters<
	typeof BrowserHost.mountEffect<Name, Props, Model, Msg, Events, IslandServices, Html.Elements>
>[0]

export interface NativePageSpec<Tags extends RouteTag, Props> {
	readonly routes: ReadonlyArray<Tags>
	/** The instance survives a navigation while this stays equal (default: the route tag). */
	readonly key?: (route: RouteOf<Tags>) => string
	/** The page's props, from the route and the root's context; plain data. */
	readonly props: (route: RouteOf<Tags>, context: PageContext) => Props
	/** The props' Schema (the component's own), so they travel in the Foldkit Model. */
	readonly propsSchema: Schema.Codec<Props>
	/** The trail before the page reports its own. */
	readonly breadcrumbs: ReadonlyArray<BreadcrumbEntry>
	/** Reads warmed on link intent, built with `cachedRead(...).preload` under the page's own args. */
	readonly preload?: (
		route: RouteOf<Tags>,
		context: PageContext,
		nowMs: number,
	) => ReadonlyArray<NativePreload<Resources>>
}

/**
 * Registers an Effect UI page with the Foldkit root under `id`. The page's breadcrumbs come from
 * its `Outbox`; its requests become the root's `PageOutMessage`s.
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
	const IslandModel = islandModel(spec.propsSchema)
	type IslandModel = typeof IslandModel.Type
	const Reported = Schema.Union([IslandMessage.ReportedBreadcrumbs, IslandMessage.ReportedRequest])
	type Reported = typeof Reported.Type

	const RunIsland = Mount.defineStream(`RunNativePage:${id}`, {
		args: { islandKey: Schema.String, props: spec.propsSchema },
		messages: [IslandMessage.ReportedBreadcrumbs, IslandMessage.ReportedRequest],
		execute: ({ element, islandKey, props }) =>
			Stream.callback<Reported>((queue) =>
				Effect.gen(function* () {
					beginIsland(islandKey)
					const context = yield* Deferred.await(resources)
					const outbox = Outbox.make({
						request: (out) => Queue.offerUnsafe(queue, IslandMessage.ReportedRequest({ out })),
						breadcrumbs: (entries) =>
							Queue.offerUnsafe(queue, IslandMessage.ReportedBreadcrumbs({ entries })),
					})
					const root = yield* BrowserHost.mountEffect(component, Effect.succeed(props), element, {
						head: false,
						key: islandKey,
					}).pipe(
						// The telemetry wraps the tracer the resources carry, and wins over it.
						// oxlint-disable-next-line effecttsgo/strict-effect-provide -- the island's mount is its entry point
						Effect.provide(
							nativeTelemetry.pipe(
								Layer.provideMerge(Layer.merge(Layer.succeedContext(context), outbox)),
							),
						),
					)
					yield* Effect.acquireRelease(
						Effect.sync(() => registerIsland(islandKey, root)),
						(release) => Effect.sync(release),
					)
					return yield* Effect.never
				}),
			),
	})

	const ownsRoute = (route: AppRoute): route is RouteOf<Tags> =>
		Arr.some(spec.routes, (tag) => tag === route._tag)
	const keyOf = (route: RouteOf<Tags>) => (spec.key ? spec.key(route) : route._tag)
	const islandKeyOf = (route: RouteOf<Tags>, context: PageContext) =>
		`${id}|${keyOf(route)}|${context.orgId}`

	const withProps = (model: IslandModel, route: RouteOf<Tags>, context: PageContext) => {
		const props = spec.props(route, context)
		return {
			model: { ...model, route, props },
			commands: [PushProps({ islandKey: model.islandKey, props })],
		}
	}

	return definePage(
		id,
		{ Model: IslandModel, Message: IslandMessage },
		{
			routes: spec.routes,
			key: spec.key,
			// A page without preloads warms nothing: no Command, so no key is held.
			preload: (route, context, nowMs) =>
				Arr.map(spec.preload?.(route, context, nowMs) ?? [], preloadCommand),
			init: (route, context) => ({
				model: {
					islandKey: islandKeyOf(route, context),
					route,
					props: spec.props(route, context),
					breadcrumbs: spec.breadcrumbs,
				},
				commands: [CaptureResources()],
			}),
			update: (model, message) =>
				IslandMessage.match(message, {
					ReportedBreadcrumbs: ({ entries }) => ({ model: { ...model, breadcrumbs: entries } }),
					ReportedRequest: ({ out }) => ({ model, outMessage: out }),
					CapturedResources: () => ({ model }),
					PushedProps: () => ({ model }),
					PreloadedRead: () => ({ model }),
				}),
			routeChanged: (model, route, context) => withProps(model, route, context),
			contextChanged: (model, context) =>
				ownsRoute(model.route) ? withProps(model, model.route, context) : { model },
			view: Submodel.defineView<IslandModel, IslandMessage, PageViewInputs>((model, _inputs, h) =>
				h.div(
					[
						h.Class("contents"),
						h.DataAttribute("native-page", id),
						h.OnMount(RunIsland({ islandKey: model.islandKey, props: model.props })),
					],
					[],
				),
			),
			breadcrumbs: (model) => model.breadcrumbs,
		},
	)
}
