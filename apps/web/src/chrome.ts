/**
 * What a native page tells the shell about itself (breadcrumbs, the navigation guard, its data
 * source, its top bar actions) and what it hears back from the root. Each is a Subscription for
 * the page's `subscriptions`: a report is keyed on its value, so a new value closes the old
 * report and sends the new one.
 */
import { Subscription } from "effect/ui"
import { Array as Arr, Effect, Option, Schema, Stream } from "effect"
import type { BreadcrumbEntry } from "./breadcrumb"
import type { PageSourceRef } from "./root/shell/source-link"
import { Inbox, type IslandEvent, type IslandReport, Outbox, type PageRails } from "./outbox"

/** Reports once when the Subscription starts; its key decides when it starts again. */
const reportOnce = (report: IslandReport) =>
	Stream.fromEffectDrain(Effect.flatMap(Effect.service(Outbox), (outbox) => outbox.report(report)))

const trailKey = (entries: ReadonlyArray<BreadcrumbEntry>): string =>
	Arr.join(
		Arr.map(entries, (entry) => `${entry.label}\t${entry.href ?? ""}\t${entry.isPageHeading === true}`),
		"\n",
	)

/** The page's breadcrumb trail, reported whenever it changes. */
export const reportBreadcrumbs = (entries: ReadonlyArray<BreadcrumbEntry>) =>
	// Deps are primitives: the trail's text is its key, and the closure holds the trail itself.
	Subscription.make("breadcrumbs", trailKey(entries), () => reportOnce({ _tag: "Breadcrumbs", entries }))

/**
 * The navigation guard: while `isBlocking`, a link, Back or tab close that would leave the page
 * is held and the page hears `BlockedNavigation` instead (`onIslandEvents`). It asks, then leaves
 * with `LeavePage` or stays. The report lands a moment after the Model changes, as a
 * Subscription restart does.
 */
export const reportBlocking = (isBlocking: boolean) =>
	Subscription.make("blocking", isBlocking, (blocking) =>
		reportOnce({ _tag: "Blocking", isBlocking: blocking }),
	)

/**
 * The same guard for a page with no dialog of its own: while `isDirty` the root asks "Unsaved
 * changes" with `prompt`, and leaves or stays.
 */
export const confirmUnsavedEdits = (isDirty: boolean, prompt: string) =>
	Subscription.make("blocking", isDirty, (isBlocking) =>
		reportOnce({ _tag: "Blocking", isBlocking, leavePrompt: prompt }),
	)

/** Where the page's data comes from, for the top bar's source link; `null` until the page knows. */
export const reportSource = (source: PageSourceRef | null) =>
	Subscription.make(
		"source",
		source === null
			? null
			: source._tag === "Platform"
				? `platform:${source.platform}`
				: `id:${source.sourceId}`,
		() => reportOnce({ _tag: "Source", source }),
	)

/**
 * The props of the page's top bar actions (`defineNativePage`'s `topbar`), as the page's
 * `topbar.propsSchema` encodes them; reported whenever they change.
 */
export const reportTopbar = <A, I>(schema: Schema.Codec<A, I>, props: A) => {
	const json = Option.getOrNull(Schema.encodeOption(Schema.fromJsonString(schema))(props))
	return Subscription.make("topbar", json, (encoded) =>
		encoded === null ? Stream.empty : reportOnce({ _tag: "Topbar", json: encoded }),
	)
}

/**
 * The rails the page draws (`DashboardPage`'s `filters` and `rightPanel`), reported whenever they
 * change. Below `xl` the shell shows a trigger for each, holds which sheet is open and hands it to
 * the page as `openRail`; the page draws the sheet and closes it with `CloseRailSheet`.
 */
export const reportRails = (rails: PageRails) =>
	Subscription.make(
		"rails",
		`${rails.filters === null ? "-" : `f:${rails.filters.label ?? ""}`}|${rails.right}`,
		() => reportOnce({ _tag: "Rails", rails }),
	)

/** What a page does with each thing the root tells it; leave out what it never hears. */
export interface IslandHandlers<Msg, TopbarEvent = never> {
	/** A navigation the guard held (`reportBlocking`): ask, then `LeavePage` or stay. */
	readonly blockedNavigation?: (url: string) => Msg
	/** The button of a toast this page raised with an `action`. */
	readonly toastAction?: (actionId: string) => Msg
	/** Back on a revivable page: Model, queries and DOM are as it left them. */
	readonly revived?: () => Msg
	/** Every integration status answered; `context.infra` already holds them. */
	readonly infraSurfacesSettled?: () => Msg
	/** The events of the page's top bar actions (their component's `events` Schema), as messages. */
	readonly topbar?: {
		readonly events: Schema.Schema<TopbarEvent>
		readonly handle: (event: TopbarEvent) => Msg
	}
}

const HANDLERS = ["blockedNavigation", "toastAction", "revived", "infraSurfacesSettled", "topbar"] as const

const handled = <Msg, TopbarEvent>(
	handlers: IslandHandlers<Msg, TopbarEvent>,
	event: IslandEvent,
): Msg | undefined => {
	switch (event._tag) {
		case "BlockedNavigation":
			return handlers.blockedNavigation?.(event.url)
		case "ClickedToastAction":
			return handlers.toastAction?.(event.actionId)
		case "Revived":
			return handlers.revived?.()
		case "SettledInfraSurfaces":
			return handlers.infraSurfacesSettled?.()
		case "EmittedTopbar": {
			const topbar = handlers.topbar
			return topbar !== undefined && Schema.is(topbar.events)(event.event)
				? topbar.handle(event.event)
				: undefined
		}
	}
}

/**
 * The root's events for this page, as its messages. The handlers must be plain constructors:
 * the Subscription keeps the first ones it was given while the set of handled events stays the same.
 */
export const onIslandEvents = <Msg, TopbarEvent = never>(handlers: IslandHandlers<Msg, TopbarEvent>) =>
	Subscription.make(
		"island-events",
		Arr.join(
			Arr.filter(HANDLERS, (name) => handlers[name] !== undefined),
			",",
		),
		() =>
			Stream.unwrap(
				Effect.map(Effect.service(Inbox), (inbox) =>
					inbox.events.pipe(
						Stream.map((event) => handled(handlers, event)),
						Stream.filter((message): message is Msg => message !== undefined),
					),
				),
			),
	)
