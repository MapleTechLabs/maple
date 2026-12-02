// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The two channels between a native page and the Foldkit root it is mounted in. The `Outbox`
 * carries what the page reports (its requests, the `PageOutMessage`s a Foldkit page returns, and
 * its chrome); the `Inbox` carries what the root tells the page (a held navigation, a toast's
 * button, a revive). Island phase only: after the root swap the root's providers take both.
 */
import { PullSourcePlatform } from "@maple/primitives"
import { Context, Effect, Layer, PubSub, Schema, Stream } from "effect"
import { NavigationToast, PageOutMessage } from "../page/contract"

export const Breadcrumb = Schema.Struct({
	label: Schema.String,
	href: Schema.optionalKey(Schema.String),
	isPageHeading: Schema.optionalKey(Schema.Boolean),
})

/** `PageSourceRef`, as a Schema: the top bar's source link. */
export const SourceRef = Schema.Union([
	Schema.TaggedStruct("Platform", { platform: PullSourcePlatform }),
	Schema.TaggedStruct("Id", { sourceId: Schema.String }),
])

/** A page's rails: the filter rail (its sheet's label, `null` for "Filters"), and the context rail. */
export const PageRails = Schema.Struct({
	filters: Schema.NullOr(Schema.Struct({ label: Schema.NullOr(Schema.String) })),
	right: Schema.Boolean,
})
export type PageRails = typeof PageRails.Type

/** No rails: what a page reports until it reports its own. */
export const NO_RAILS: PageRails = { filters: null, right: false }
/** A filter rail with the default "Filters" sheet. */
export const FILTER_RAIL: PageRails = { filters: { label: null }, right: false }
/** A context rail (`DashboardPage`'s `rightPanel`). */
export const CONTEXT_RAIL: PageRails = { filters: null, right: true }

/** A toast's own button: the root sends `actionId` back to the page open when it is clicked. */
export const ToastAction = Schema.Struct({ label: Schema.String, actionId: Schema.String })

/** A toast a native page raises; no timeout means the toast's default. */
export const NativeToast = Schema.Struct({
	...NavigationToast.fields,
	/** Wins over `rootAction` when both are set. */
	action: Schema.optionalKey(Schema.NullOr(ToastAction)),
})
export type NativeToast = typeof NativeToast.Type

/** What a page reports to the root. */
export const IslandReport = Schema.Union([
	/** A request the root answers as it answers a Foldkit page's `PageOutMessage`. */
	Schema.TaggedStruct("Request", { out: PageOutMessage }),
	Schema.TaggedStruct("Toast", { toast: NativeToast }),
	/** A navigation the page already confirmed: the root lets it past the page's guard. */
	Schema.TaggedStruct("Leave", { url: Schema.String, isReplace: Schema.Boolean }),
	Schema.TaggedStruct("Breadcrumbs", { entries: Schema.Array(Breadcrumb) }),
	/** Unsaved state: a link, Back or tab close that would leave the page asks first. */
	Schema.TaggedStruct("Blocking", { isBlocking: Schema.Boolean }),
	Schema.TaggedStruct("Source", { source: Schema.NullOr(SourceRef) }),
	/** The top bar actions' props as JSON, encoded by the page's `topbar.propsSchema`. */
	Schema.TaggedStruct("Topbar", { json: Schema.String }),
	/** The rails the page draws, which the shell turns into sheet triggers below `lg`. */
	Schema.TaggedStruct("Rails", { rails: PageRails }),
])
export type IslandReport = typeof IslandReport.Type

export class Outbox extends Context.Service<
	Outbox,
	{ readonly report: (report: IslandReport) => Effect.Effect<void> }
>()("@maple/web/native/Outbox") {
	/** An outbox over a plain callback, as the island mount hands it over. */
	static readonly make = (report: (report: IslandReport) => void): Layer.Layer<Outbox> =>
		Layer.succeed(Outbox, { report: (value) => Effect.sync(() => report(value)) })

	/** An outbox that drops every report: tests and labs that do not look at it. */
	static readonly silent: Layer.Layer<Outbox> = Outbox.make(() => undefined)
}

/** What the root tells a page. */
export const IslandEvent = Schema.Union([
	/** A link or Back would leave while the page blocks: it asks, then sends `Leave` or stays. */
	Schema.TaggedStruct("BlockedNavigation", { url: Schema.String }),
	/** The button of a toast this page raised (`ShowToast` with an `action`). */
	Schema.TaggedStruct("ClickedToastAction", { actionId: Schema.String }),
	/** The page came back from parked, its Model, queries and DOM as it left them. */
	Schema.TaggedStruct("Revived", {}),
	/** Every integration status answered (`context.infra` holds them already). */
	Schema.TaggedStruct("SettledInfraSurfaces", {}),
	/** An event of the page's top bar actions component, as it emitted it. */
	Schema.TaggedStruct("EmittedTopbar", { event: Schema.Unknown }),
])
export type IslandEvent = typeof IslandEvent.Type

export class Inbox extends Context.Service<Inbox, { readonly events: Stream.Stream<IslandEvent> }>()(
	"@maple/web/native/Inbox",
) {
	/** An inbox over a PubSub the island publishes to. */
	static readonly fromPubSub = (pubsub: PubSub.PubSub<IslandEvent>): Layer.Layer<Inbox> =>
		Layer.succeed(Inbox, { events: Stream.fromPubSub(pubsub) })

	/** An inbox that never delivers: tests and labs. */
	static readonly empty: Layer.Layer<Inbox> = Layer.succeed(Inbox, { events: Stream.never })
}
