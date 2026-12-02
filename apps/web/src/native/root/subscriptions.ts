// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The native root's Subscriptions, as the Foldkit root's `subscription.ts`: the URL (Back, Forward
 * and in-app links), the session, the shell's streams, the delegated tooltip, the page guard's unload
 * prompt, and every hosted page's reports.
 */
import { Subscription } from "@effect/ui"
import * as TooltipHost from "@maple/views/ui/tooltip-host"
import { Array as Arr, Duration, Effect, Option, Stream, String as Str } from "effect"
import { pollTicks } from "../../data/poll"
import { rendersShell } from "../../page/chrome"
import { collectionLoadFailed } from "../../page/kit/collection-load"
import { getNoCardTrial } from "../../page/kit/billing/plan-gating"
import * as TimeRangePicker from "../../page/kit/time-range-picker"
import { customerOf } from "../../page/onboarding/plan-gate"
import { SELF_HOSTED_AUTH_EVENT } from "../../platform/auth-api"
import { isClerkAuthEnabled } from "../../platform/auth-mode"
import { clerkSnapshots } from "../../platform/clerk"
import {
	readEffectiveTimeZone,
	TIME_ZONE_PREFERENCE_EVENT,
	TIMEZONE_STORAGE_KEY,
} from "../../platform/time-zone"
import { hrefOf } from "../../route"
import * as Shell from "../../shell"
import { isAlertsOpenAt } from "../../shell/nav"
import { staleBuildRecovery } from "../../shell/version"
import type { RootServices } from "./commands"
import { RootMessage, type RootModel } from "./model"
import { PageChannels } from "./pages"
import { isLabMode } from "./session"

type RootSubscription = Subscription.Subscription<RootMessage, RootServices>

const toShell = (message: Shell.Message) => RootMessage.GotShellMessage({ message })
const toTooltip = (message: TooltipHost.Message) => RootMessage.GotTooltipMessage({ message })

/** A same-origin link the router follows: a plain left click, no target, no download. */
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

const linkClicks: Stream.Stream<RootMessage> = Stream.fromEventListener<MouseEvent>(document, "click").pipe(
	Stream.flatMap((event) =>
		Stream.fromIterable(
			Option.toArray(
				Option.map(internalHrefOf(event), (href) => RootMessage.ClickedInternalLink({ href })),
			),
		),
	),
)

const poppedUrls: Stream.Stream<RootMessage> = Stream.fromEventListener<PopStateEvent>(
	window,
	"popstate",
).pipe(Stream.map(() => RootMessage.PoppedUrl({ href: window.location.href })))

/** Emits nothing: the browser's own leave prompt on reload or tab close, while subscribed. */
const unloadPrompt: Stream.Stream<RootMessage> = Stream.fromEventListener<BeforeUnloadEvent>(
	window,
	"beforeunload",
).pipe(
	Stream.tap((event) => Effect.sync(() => event.preventDefault())),
	Stream.drain,
)

/** Emits nothing: an Alt+click on a tri-state filter label presses that row's Exclude button. */
const altClickExclude: Stream.Stream<RootMessage> = Stream.fromEventListener<MouseEvent>(
	document,
	"click",
).pipe(
	Stream.tap((event) =>
		Effect.sync(() => {
			const label =
				event.target instanceof Element ? event.target.closest("label[data-alt-exclude]") : null
			const exclude = label?.parentElement?.querySelector("button[data-filter-exclude]")
			if (!event.altKey || !(exclude instanceof HTMLButtonElement)) return
			event.preventDefault()
			exclude.click()
		}),
	),
	Stream.drain,
)

/** This tab's zone pick, or another tab's `storage` write of the key. */
const timeZoneChanges: Stream.Stream<RootMessage> = Stream.merge(
	Stream.map(Stream.fromEventListener(window, TIME_ZONE_PREFERENCE_EVENT), () => true),
	Stream.map(
		Stream.fromEventListener<StorageEvent>(window, "storage"),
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
	const shellOpen = isShellOpen(model)
	const dashboardsOrg = dashboardsOrgOf(model)
	const alertsOrg = isAlertsOpenAt(currentPathOf(model)) ? shellOrgOf(model) : null
	const onCallAt = model.session._tag === "SignedIn" ? Shell.onCallReadAt(model.shell) : null
	const isBlocking = model.page?.isBlocking === true
	const isOnTrial = getNoCardTrial(customerOf(model.customer), model.customer.readAtMs ?? 0) !== null
	// A lab stays on its route: its state bar's links load a fresh lab.
	const isLab = isLabMode()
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
				Stream.map(Stream.fromEventListener(window, SELF_HOSTED_AUTH_EVENT), () =>
					RootMessage.ChangedSelfHostedSession(),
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
		Subscription.make("shell-viewport", Stream.map(Shell.viewportChanges, toShell)),
		Subscription.make("shell-filter-viewport", Stream.map(Shell.filterViewportChanges, toShell)),
		Subscription.make("shell-small-viewport", Stream.map(Shell.smallViewportChanges, toShell)),
		...when(
			shellOpen,
			Subscription.make("shell-sidebar-shortcut", Stream.map(Shell.sidebarShortcut, toShell)),
		),
		...when(
			shellOpen,
			Subscription.make("shell-global-shortcuts", Stream.map(Shell.globalShortcuts, toShell)),
		),
		...(alertsOrg === null
			? []
			: [
					Subscription.make("shell-alerts-inbox", alertsOrg, (orgId) =>
						Shell.alertsInboxCounts(orgId, (count) =>
							toShell(Shell.Message.UpdatedAlertsInboxCount({ orgId, count })),
						),
					),
				]),
		...(dashboardsOrg === null
			? []
			: [
					Subscription.make("shell-dashboards", dashboardsOrg, (orgId) =>
						Shell.pinnedDashboardRows(orgId, (dashboards) =>
							toShell(Shell.Message.SucceededLoadDashboards({ orgId, dashboards })),
						),
					),
				]),
		...(dashboardsOrg === null ||
		(model.shell.dashboards._tag !== "Idle" && model.shell.dashboards._tag !== "Loading")
			? []
			: [
					Subscription.make("shell-dashboards-load", dashboardsOrg, (orgId) =>
						collectionLoadFailed(`dashboards:${orgId}`, () =>
							toShell(Shell.Message.FailedLoadDashboards({ orgId })),
						),
					),
				]),
		...(onCallAt === null
			? []
			: [
					Subscription.make("shell-oncall-timer", onCallAt, (atMs) =>
						Stream.map(Shell.onCallTimer(atMs), toShell),
					),
				]),
		...when(
			shellOpen,
			Subscription.make(
				"shell-oncall-events",
				Stream.map(Stream.merge(Shell.onCallWakes, Shell.onCallChanges), toShell),
			),
		),
		Subscription.make("shell-favorites", Stream.map(Shell.favoritesChanges, toShell)),
		...when(
			Shell.BUILT_COMMIT.length > 0 && !model.shell.isAppOutdated && model.session._tag === "SignedIn",
			Subscription.make("shell-version-poll", Stream.map(Shell.versionChecks, toShell)),
		),
		...when(
			Shell.BUILT_COMMIT.length > 0,
			Subscription.make("shell-stale-build", isBlocking, (blocking) =>
				Stream.map(staleBuildRecovery(blocking), toShell),
			),
		),
		Subscription.make("tooltip-triggers", Stream.map(TooltipHost.triggerEvents, toTooltip)),
		...when(
			TooltipHost.isEngaged(model.tooltip),
			Subscription.make("tooltip-engaged", Stream.map(TooltipHost.whileEngaged, toTooltip)),
		),
		...when(isBlocking, Subscription.make("unload-guard", unloadPrompt)),
		Subscription.make("alt-click-exclude", altClickExclude),
		Subscription.make("time-zone-preference", timeZoneChanges),
		Subscription.make("time-range-hotkey", TimeRangePicker.openOnHotkey<RootMessage>()),
	]
}
