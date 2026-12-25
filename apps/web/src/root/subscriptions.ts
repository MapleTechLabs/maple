/**
 * The native root's Subscriptions, as the Foldkit root's `subscription.ts`: the URL (Back, Forward
 * and in-app links), the session, the shell's streams, the page guard's unload
 * prompt, and every hosted page's reports.
 */
import { Subscription } from "effect/ui"
import { eventsFilterMap, eventsFilterMapPreventDefault } from "@maple/views/lib/dom-events"
import { Array as Arr, Duration, Effect, Option, Stream, String as Str } from "effect"
import { pollTicks } from "../data/poll"
import { rendersShell } from "../shell/chrome"
import { collectionLoadFailed } from "../kit/collection-load"
import { getNoCardTrial } from "../kit/billing/plan-gating"
import * as TimeRangePicker from "../kit/time-range-picker"
import { customerOf } from "../pages/onboarding/model/plan-gate"
import { SELF_HOSTED_AUTH_EVENT } from "../platform/auth-api"
import { isClerkAuthEnabled } from "../platform/auth-mode"
import { clerkSnapshots } from "../platform/clerk"
import { lastApiTraceStream } from "../platform/last-api-trace"
import {
	readEffectiveTimeZone,
	TIME_ZONE_PREFERENCE_EVENT,
	TIMEZONE_STORAGE_KEY,
} from "../platform/time-zone"
import { hrefOf } from "../route"
import { alertsInboxCounts } from "./shell/alerts-inbox"
import { pinnedDashboardRows } from "./shell/dashboards-shape"
import { isAlertsOpenAt } from "./shell/nav"
import { navigated, type RootServices } from "./commands"
import { RootMessage, type RootModel } from "./model"
import { PageChannels } from "./pages"
import { linkIntents } from "./preload"
import { flagOf, isLabMode } from "./session"
import { ShellMessage } from "./shell/message"
import {
	favoritesChanges,
	filterViewportChanges,
	globalShortcuts,
	onCallChanges,
	onCallTimer,
	onCallWakes,
	sidebarShortcut,
	smallViewportChanges,
	unsavedEditsPrompt,
	viewportChanges,
} from "./shell/streams"
import { BUILT_COMMIT, staleBuildRecovery, versionChecks } from "./shell/version"

/**
 * A DOM event stream that reads its target on subscribe, so importing this needs no DOM. It queues
 * each event: a cancel belongs in `eventsFilterMap`, which runs inside the dispatch.
 */
const domEvents = <E extends Event = Event>(target: () => EventTarget, type: string): Stream.Stream<E> =>
	Stream.suspend(() => Stream.fromEventListener<E>(target(), type))

type RootSubscription = Subscription.Subscription<RootMessage, RootServices>

const toShell = (message: ShellMessage) => RootMessage.GotShellMessage({ message })

/**
 * A same-origin link the router follows: a plain left click, no target, no download. Runs inside the
 * click's dispatch, so its `preventDefault` stops the browser's own navigation.
 */
const internalHrefOf = (event: MouseEvent): Option.Option<string> => {
	if (
		event.defaultPrevented ||
		event.button !== 0 ||
		event.metaKey ||
		event.ctrlKey ||
		event.shiftKey ||
		event.altKey
	)
		return Option.none()
	const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null
	if (!(anchor instanceof HTMLAnchorElement)) return Option.none()
	if (anchor.target !== "" && anchor.target !== "_self") return Option.none()
	if (anchor.hasAttribute("download") || anchor.getAttribute("rel") === "external") return Option.none()
	const url = new URL(anchor.href, window.location.href)
	if (url.origin !== window.location.origin) return Option.none()
	// A same-page hash (the skip link) is the browser's.
	if (url.pathname === window.location.pathname && url.search === window.location.search && url.hash !== "")
		return Option.none()
	event.preventDefault()
	return Option.some(`${url.pathname}${url.search}${url.hash}`)
}

const linkClicks: Stream.Stream<RootMessage> = eventsFilterMap({
	target: () => document,
	type: "click",
	filterMapEvent: (event) =>
		Option.map(internalHrefOf(event), (href) => RootMessage.ClickedInternalLink({ href })),
})

const poppedUrls: Stream.Stream<RootMessage> = domEvents<PopStateEvent>(() => window, "popstate").pipe(
	Stream.map(() => {
		navigated()
		return RootMessage.PoppedUrl({ href: window.location.href })
	}),
)

/** Emits nothing: the browser's own leave prompt on reload or tab close, while subscribed. */
const unloadPrompt: Stream.Stream<RootMessage> = eventsFilterMapPreventDefault({
	target: () => window,
	type: "beforeunload",
	filterMapEvent: () => Option.some(undefined),
}).pipe(Stream.drain)

/** Emits nothing: an Alt+click on a tri-state filter label presses that row's Exclude button. */
const altClickExclude: Stream.Stream<RootMessage> = eventsFilterMap({
	target: () => document,
	type: "click",
	filterMapEvent: (event) => {
		const label = event.target instanceof Element ? event.target.closest("label[data-alt-exclude]") : null
		const exclude = label?.parentElement?.querySelector("button[data-filter-exclude]")
		if (!event.altKey || !(exclude instanceof HTMLButtonElement)) return Option.none()
		// In the dispatch, so the label's own activation (toggling its checkbox) is cancelled.
		event.preventDefault()
		exclude.click()
		return Option.none()
	},
})

/** This tab's zone pick, or another tab's `storage` write of the key. */
export const timeZoneChanges: Stream.Stream<RootMessage> = Stream.merge(
	Stream.map(
		domEvents(() => window, TIME_ZONE_PREFERENCE_EVENT),
		() => true,
	),
	Stream.map(
		domEvents<StorageEvent>(() => window, "storage"),
		(event) => event.key === TIMEZONE_STORAGE_KEY,
	),
).pipe(
	Stream.filter((isPreference) => isPreference),
	Stream.mapEffect(() => readEffectiveTimeZone),
	Stream.map((timeZone) => RootMessage.ChangedTimeZonePreference({ timeZone })),
)

const isShellOpen = (model: RootModel): boolean =>
	model.session._tag === "SignedIn" && rendersShell(model.route)

const shellOrgOf = (model: RootModel): string | null =>
	isShellOpen(model) ? Option.getOrNull(model.shell.maybeOrgId) : null

const currentPathOf = (model: RootModel): string => Arr.headNonEmpty(Str.split(hrefOf(model.route), "?"))

/** The org whose `dashboards` the sidebar reads, once it wants them. */
const dashboardsOrgOf = (model: RootModel): string | null =>
	model.shell.hasRequestedSidebarData || model.isPaletteOpen ? shellOrgOf(model) : null

const when = (condition: boolean, subscription: RootSubscription): ReadonlyArray<RootSubscription> =>
	condition ? [subscription] : []

export const rootSubscriptions = (model: RootModel): ReadonlyArray<RootSubscription> => {
	// A lab stays on its route: its state bar's links load a fresh lab.
	const isLab = isLabMode()
	const shellOpen = isShellOpen(model)
	const dashboardsOrg = dashboardsOrgOf(model)
	const traceOrg = model.isPaletteOpen ? null : shellOrgOf(model)
	const alertsOrg = isAlertsOpenAt(currentPathOf(model)) ? shellOrgOf(model) : null
	const migrationOrg = !isLab && flagOf(model, "migrations") ? shellOrgOf(model) : null
	const onCallAt = model.session._tag === "SignedIn" ? model.shell.onCallNextReadAtMs : null
	const isBlocking = model.page?.isBlocking === true
	const isOnTrial = getNoCardTrial(customerOf(model.customer), model.customer.readAtMs ?? 0) !== null
	return [
		...when(!isLab, Subscription.make("popped-urls", poppedUrls)),
		...when(!isLab, Subscription.make("link-clicks", linkClicks)),
		Subscription.make(
			"page-reports",
			Stream.unwrap(
				Effect.map(Effect.service(PageChannels), (channels) =>
					Stream.map(channels.reports, ({ islandKey, report }) =>
						RootMessage.PageReported({ islandKey, report }),
					),
				),
			),
		),
		...when(
			!isClerkAuthEnabled,
			Subscription.make(
				"self-hosted-session",
				Stream.map(
					domEvents(() => window, SELF_HOSTED_AUTH_EVENT),
					() => RootMessage.ChangedSelfHostedSession(),
				),
			),
		),
		...when(
			model.clerk._tag === "Loaded" && !isLab,
			Subscription.make(
				"clerk-session",
				Stream.map(clerkSnapshots, (snapshot) => RootMessage.ChangedClerkSession({ snapshot })),
			),
		),
		...when(
			isOnTrial,
			Subscription.make(
				"trial-refresh",
				Stream.map(pollTicks(Duration.hours(1)), () => RootMessage.ElapsedTrialRefresh()),
			),
		),
		Subscription.make("shell-viewport", Stream.map(viewportChanges, toShell)),
		Subscription.make("shell-filter-viewport", Stream.map(filterViewportChanges, toShell)),
		Subscription.make("shell-small-viewport", Stream.map(smallViewportChanges, toShell)),
		...when(shellOpen, Subscription.make("shell-sidebar-shortcut", Stream.map(sidebarShortcut, toShell))),
		...when(shellOpen, Subscription.make("shell-global-shortcuts", Stream.map(globalShortcuts, toShell))),
		...(alertsOrg === null
			? []
			: [
					Subscription.make("shell-alerts-inbox", alertsOrg, (orgId) =>
						alertsInboxCounts(orgId, (count) =>
							toShell(ShellMessage.UpdatedAlertsInboxCount({ orgId, count })),
						),
					),
				]),
		...(migrationOrg === null
			? []
			: [
					Subscription.make(
						"shell-migration",
						// Without a migration only the page can start one, so elsewhere it is asked for rarely.
						[
							migrationOrg,
							model.shell.migrationStatus !== null || model.route._tag === "Migration",
						],
						([, isWatched]) =>
							Stream.concat(
								Stream.succeed(undefined),
								pollTicks(isWatched ? Duration.seconds(20) : Duration.minutes(10)),
							).pipe(Stream.map(() => toShell(ShellMessage.CheckMigration()))),
					),
				]),
		...(dashboardsOrg === null
			? []
			: [
					Subscription.make("shell-dashboards", dashboardsOrg, (orgId) =>
						pinnedDashboardRows(orgId, (dashboards) =>
							toShell(ShellMessage.SucceededLoadDashboards({ orgId, dashboards })),
						),
					),
				]),
		...(dashboardsOrg === null ||
		(model.shell.dashboards._tag !== "Idle" && model.shell.dashboards._tag !== "Loading")
			? []
			: [
					Subscription.make("shell-dashboards-load", dashboardsOrg, (orgId) =>
						collectionLoadFailed(`dashboards:${orgId}`, () =>
							toShell(ShellMessage.FailedLoadDashboards({ orgId })),
						),
					),
				]),
		...(onCallAt === null
			? []
			: [
					Subscription.make("shell-oncall-timer", onCallAt, (atMs) =>
						Stream.map(onCallTimer(atMs), toShell),
					),
				]),
		...when(
			shellOpen,
			Subscription.make(
				"shell-oncall-events",
				Stream.map(Stream.merge(onCallWakes, onCallChanges), toShell),
			),
		),
		Subscription.make("shell-favorites", Stream.map(favoritesChanges, toShell)),
		...(traceOrg === null
			? []
			: [
					Subscription.make("shell-last-api-trace", traceOrg, (orgId) =>
						Stream.map(lastApiTraceStream(orgId), (trace) =>
							toShell(ShellMessage.ChangedLastApiTrace({ orgId, trace })),
						),
					),
				]),
		...when(
			BUILT_COMMIT.length > 0 && !model.shell.isAppOutdated && model.session._tag === "SignedIn",
			Subscription.make("shell-version-poll", Stream.map(versionChecks, toShell)),
		),
		...when(
			BUILT_COMMIT.length > 0,
			Subscription.make("shell-stale-build", isBlocking, (blocking) =>
				Stream.map(staleBuildRecovery(blocking), toShell),
			),
		),
		...when(isBlocking, Subscription.make("unload-guard", unloadPrompt)),
		...when(
			shellOpen && !isBlocking && !isLab,
			Subscription.make("unsaved-edits-guard", unsavedEditsPrompt),
		),
		// `defaultPreload: "intent"`: link hover, focus and touch, while a shell page is open.
		...when(
			shellOpen && !isLab,
			Subscription.make(
				"link-intents",
				Stream.map(linkIntents, (intent) =>
					intent._tag === "Intended"
						? RootMessage.IntendedLink({ href: intent.href, isImmediate: intent.isImmediate })
						: RootMessage.EndedLinkIntent({ href: intent.href }),
				),
			),
		),
		Subscription.make("alt-click-exclude", altClickExclude),
		Subscription.make("time-zone-preference", timeZoneChanges),
		Subscription.make("time-range-hotkey", TimeRangePicker.openOnHotkey<RootMessage>()),
	]
}
