/**
 * The native root's `update` (pure): the Foldkit root's `update.ts` for the session, the route, the
 * shell and toasts, with native pages' reports in place of `PageOutMessage`s.
 */
import { Number as Num, Clock, Duration, Effect, Option, Record as Rec, Schema, String as Str } from "effect"
import { fromString as urlFromString } from "@/route/url"
import type { BillingCustomer } from "@maple/domain/http"
import { getActivePlan } from "../kit/billing/plan-gating"
import { rememberedCustomerOf } from "../kit/billing/remembered-billing"
import { accessOf, customerOf, CustomerData, type CustomerSlot } from "../pages/onboarding/model/plan-gate"
import { ClerkSnapshot } from "../platform/clerk"
import { identityOf, isSameIdentity, type SessionIdentity } from "../platform/session-identity"
import { hrefOf, isPublicRoute, urlToAppRoute } from "../route"
import { type IslandReport } from "../outbox"
import {
	checkSession,
	forgetBilling,
	identify,
	preloadLazyRoute,
	publishToPage,
	reconnectOrgCollections,
	resetLastApiTrace,
	restoreDashboardWidgets,
	run,
	saveBilling,
	saveToken,
	savePlanKnown,
	waitForAuthSettle,
} from "./commands"
import { ClerkPhase, PageChunkLoad, RootMessage, type RootModel, Session } from "./model"
import { entryFor, lazyEntryFor, type PageEntry } from "./pages"
import * as Preload from "./preload"
import { runPreloads } from "./preload"
import { BUILT_COMMIT } from "./shell/version"
import {
	andThen,
	foldShell,
	foldToast,
	linkTargetOf,
	navigateTo,
	refreshCustomer,
	settle,
	showToast,
	type Step,
	stay,
	syncSessionTimeRange,
	withoutToastActions,
} from "./steps"
import { mediaOf, pageContextOf, routeOfUrl, targetAfterSignIn } from "./session"
import { ShellMessage } from "./shell/message"
import { routeChanged } from "./shell/update"

const isSameClerkSnapshot = Schema.toEquivalence(ClerkSnapshot)

/** A new URL: the route and the page it enters. Leaving `/sign-in` and back remounts its form. */
const changedUrl = (model: RootModel, href: string, entries: ReadonlyArray<PageEntry>): Step =>
	Option.match(urlFromString(href), {
		onNone: () => stay(model),
		onSome: (url) => {
			const route = urlToAppRoute(url)
			if (hrefOf(route) === hrefOf(model.route) && route._tag === model.route._tag) return stay(model)
			const isEnteringSignIn = route._tag === "SignIn" && model.route._tag !== "SignIn"
			const routed: RootModel = {
				...model,
				route,
				signInVisit: isEnteringSignIn ? Num.increment(model.signInVisit) : model.signInVisit,
				isConnectOpen: false,
				heldUrl: null,
			}
			const shell = routeChanged(model.route._tag === route._tag)(model.shell)
			return settle(entries)({ ...routed, shell })
		},
	})

type OpenedPage = NonNullable<RootModel["page"]>

/**
 * Whether going to `href` would drop the page's unsaved edits. A page the root asks for keeps them
 * across its own URLs (a tab, a filter); a page that asks itself hears of every navigation.
 */
const isLeavingEdits = (page: OpenedPage, href: string, entries: ReadonlyArray<PageEntry>): boolean =>
	page.isBlocking &&
	(page.leavePrompt === null ||
		!Option.exists(
			Option.flatMap(routeOfUrl(href), (route) => entryFor(entries, route)),
			([entry, key]) => Str.startsWith(`${entry.id}|${key}|`)(page.islandKey),
		))

/** Holds a navigation: the root asks when the page gave it the words, else the page does. */
const held = (model: RootModel, page: OpenedPage, url: string, isPopped: boolean): Step =>
	page.leavePrompt === null
		? stay(model, [
				run("HoldNavigation", publishToPage(page.islandKey, { _tag: "BlockedNavigation", url })),
			])
		: stay({ ...model, heldUrl: { href: url, isPopped } })

/** The identity the model names; `undefined` before Clerk's first answer. */
const sessionIdentityOf = (model: RootModel): SessionIdentity | null | undefined =>
	model.clerkSnapshot === null
		? undefined
		: identityOf(
				model.clerkSnapshot,
				Option.getOrNull(model.clerkSnapshot.maybeOrgId) === model.customer.orgId
					? (getActivePlan(customerOf(model.customer))?.planId ?? null)
					: null,
			)

const signedIn = (model: RootModel, maybeOrgId: RootModel["session"], entries: ReadonlyArray<PageEntry>) =>
	settle(entries)({ ...model, session: maybeOrgId })

const signedOut = (model: RootModel, entries: ReadonlyArray<PageEntry>) =>
	andThen(
		stay(
			{
				...model,
				session: Session.SignedOut(),
				shell: { ...model.shell, lastApiTrace: null, rememberedBilling: {} },
			},
			// Billing is cleared again here: a read still out when sign-out began may have saved its answer.
			model.session._tag === "SignedOut"
				? []
				: [run("ClearLastApiTrace", resetLastApiTrace), run("ClearRememberedBilling", forgetBilling)],
		),
		settle(entries),
	)

/** `useClerkAuthSettled`: a signed-out first answer waits for a refreshing session, except on public pages. */
const appliedClerkSnapshot = (
	previous: RootModel,
	snapshot: ClerkSnapshot,
	isFirstAnswer: boolean,
	entries: ReadonlyArray<PageEntry>,
): Step => {
	const model = { ...previous, clerkSnapshot: snapshot }
	const identity = sessionIdentityOf(model)
	const known = sessionIdentityOf(previous)
	const identifies =
		identity === undefined || (known !== undefined && isSameIdentity(known, identity))
			? []
			: [run("IdentifySession", identify(identity))]
	if (Option.isSome(snapshot.maybeUserId)) {
		// The API rejects a pending session: nothing org-scoped loads until the task is done.
		const session = Session.SignedIn({
			maybeOrgId: Option.isSome(snapshot.maybePendingTask) ? Option.none() : snapshot.maybeOrgId,
		})
		return andThen(stay(model, identifies), (next) => signedIn(next, session, entries))
	}
	if (model.session._tag !== "Resolving")
		return andThen(stay(model, identifies), (next) => signedOut(next, entries))
	if (!isFirstAnswer) return stay(model)
	return isPublicRoute(model.route)
		? signedOut(model, entries)
		: stay(model, [run("WaitForAuthSettle", waitForAuthSettle)])
}

/** The banners' memory of the org, brought up to a fresh answer; an org with nothing to say has none. */
const rememberedBilling = (
	model: RootModel,
	orgId: string,
	customer: BillingCustomer,
	readAtMs: number,
): Step => {
	const { shell } = model
	if (model.session._tag !== "SignedIn") return stay(model)
	const kept = rememberedCustomerOf(customer, readAtMs)
	const next =
		kept === null
			? Rec.remove(shell.rememberedBilling, orgId)
			: Rec.set(shell.rememberedBilling, orgId, { customer: kept, readAtMs })
	// Written even when this tab holds none: another tab may have saved one since it opened.
	return stay({ ...model, shell: { ...shell, rememberedBilling: next } }, [
		run("SaveRememberedBilling", saveBilling(orgId, kept)),
	])
}

/** A customer read for the current org settled: remember the access, then re-run the gates. */
const settledCustomer = (
	model: RootModel,
	orgId: string,
	data: CustomerSlot["data"],
	entries: ReadonlyArray<PageEntry>,
	readAtMs?: number,
): Step => {
	if (model.customer.orgId !== orgId) return stay(model)
	const at = readAtMs ?? model.customer.readAtMs
	const next: RootModel = {
		...model,
		customer: at === undefined ? { orgId, data } : { orgId, data, readAtMs: at },
	}
	const access = accessOf(next.customer)
	const known = sessionIdentityOf(model)
	const identity = sessionIdentityOf(next)
	return andThen(
		stay(next, [
			...(known === undefined || identity === undefined || isSameIdentity(known, identity)
				? []
				: [run("IdentifySession", identify(identity))]),
			...(access === "app" || access === "onboarding"
				? [run("SaveSelectedPlanKnown", savePlanKnown(orgId, access === "app"))]
				: []),
		]),
		settle(entries),
	)
}

/** One report of a hosted page (or an onboarding screen), as the root acts on it. */
const reported = (
	model: RootModel,
	islandKey: string,
	report: IslandReport,
	entries: ReadonlyArray<PageEntry>,
): Step => {
	const page = model.page !== null && model.page.islandKey === islandKey ? model.page : null
	const withPage = (patch: Partial<NonNullable<RootModel["page"]>>) =>
		page === null ? stay(model) : stay({ ...model, page: { ...page, ...patch } })
	switch (report._tag) {
		case "Breadcrumbs":
			return withPage({ breadcrumbs: report.entries })
		case "Blocking":
			return page === null || page.isBlocking === report.isBlocking
				? stay(model)
				: withPage({ isBlocking: report.isBlocking, leavePrompt: report.leavePrompt ?? null })
		case "Source":
			return withPage({ source: report.source })
		case "Topbar":
			return withPage({ topbar: report.json })
		case "Rails":
			return withPage({ rails: report.rails })
		case "Toast": {
			const { action, ...toast } = report.toast
			return showToast(model, {
				...toast,
				action:
					action === undefined || action === null
						? null
						: { label: action.label, islandKey, actionId: action.actionId },
			})
		}
		case "Leave": {
			// The guard drops first, so the root does not hold this navigation again.
			const left = page === null ? model : { ...model, page: { ...page, isBlocking: false } }
			return navigateTo(left, report.url, report.isReplace, entries)
		}
		case "Request":
			return requested(model, report.out, entries)
	}
}

type PageRequest = Extract<IslandReport, { readonly _tag: "Request" }>["out"]

const requested = (model: RootModel, out: PageRequest, entries: ReadonlyArray<PageEntry>): Step => {
	switch (out._tag) {
		case "RequestedNavigation": {
			const toasted = out.toast === undefined ? stay(model) : showToast(model, out.toast)
			const followed =
				out.followUpToast === undefined
					? toasted
					: andThen(toasted, (next) =>
							showToast(
								next,
								out.followUpToast ?? { type: "default", title: "", description: "" },
							),
						)
			return andThen(followed, (next) =>
				andThen(navigateTo(next, out.url, out.isReplace, entries), (after) =>
					out.refreshesCustomer === true ? refreshCustomer(after) : stay(after),
				),
			)
		}
		case "RequestedNamespacePin":
			return foldShell(model, ShellMessage.ClickedNamespace({ maybeNamespace: out.maybeNamespace }))
		case "RequestedInfraSurfaces":
			return foldShell(model, ShellMessage.RequestedInfraSurfaces({ isRefresh: out.isRefresh }))
		case "RequestedRailSheetClose":
			return foldShell(model, ShellMessage.ClosedRailSheets())
		case "RequestedReconnectOrgCollections":
			return stay(model, [run("ReconnectOrgCollections", reconnectOrgCollections)])
		case "RequestedCustomerRefresh":
			return andThen(
				out.toast === undefined ? stay(model) : showToast(model, out.toast),
				refreshCustomer,
			)
		case "RequestedToast":
			return showToast(model, { ...out, action: null })
	}
}

/** A toast's button: a page's action goes back to its instance, a root action runs here. */
const clickedToastAction = (model: RootModel, toastId: string): Step => {
	const pageAction = model.toastActions[toastId]
	if (pageAction !== undefined)
		return stay(model, [
			run(
				"DeliverToastAction",
				publishToPage(pageAction.islandKey, {
					_tag: "ClickedToastAction",
					actionId: pageAction.actionId,
				}),
			),
		])
	const rootAction = model.toastRootActions[toastId]
	if (rootAction === undefined) return stay(model)
	if (rootAction._tag === "ReconnectOrgCollections")
		return stay(model, [run("ReconnectOrgCollections", reconnectOrgCollections)])
	return stay(model, [
		run(
			"RestoreDashboardWidgets",
			Effect.map(restoreDashboardWidgets(rootAction), (error) =>
				RootMessage.CompletedRestoreDashboardWidgets({ error }),
			),
		),
	])
}

/** The shell's keys and menu items that open the root's dialogs; the shell closes its menu for each. */
const shellMessage = (model: RootModel, message: ShellMessage): Step => {
	switch (message._tag) {
		case "ClickedSearch":
		case "PressedPaletteShortcut":
			return foldShell({ ...model, isPaletteOpen: true }, message)
		case "PressedShortcutsKey":
			// The palette closes as the dialog opens.
			return foldShell({ ...model, isPaletteOpen: false, isShortcutsOpen: true }, message)
		case "ClickedKeyboardShortcuts":
			return foldShell({ ...model, isShortcutsOpen: true }, message)
		case "ClickedSupportChannel":
			return foldShell({ ...model, isSupportChannelOpen: true }, message)
		default:
			return foldShell(model, message)
	}
}

/** The delay ran out on a link still intended: its route's chunk and page preloads run under that route's context. */
const preloadLink = (
	model: RootModel,
	href: string,
	nowMs: number,
	entries: ReadonlyArray<PageEntry>,
): Step =>
	Option.match(
		Option.flatMap(urlFromString(new URL(linkTargetOf(model, href), href).href), (url) => {
			const route = urlToAppRoute(url)
			return Option.map(pageContextOf({ ...model, route }), (context) => ({
				route,
				envelope: { context, media: mediaOf(model) },
			}))
		}),
		{
			onNone: () => stay(model),
			onSome: ({ route, envelope }) =>
				Option.match(entryFor(entries, route), {
					onSome: ([entry]) => {
						const preloads = entry.preload(route, envelope, nowMs)
						return preloads.length === 0
							? stay(model)
							: stay(model, [
									run("Preload", Effect.as(runPreloads(preloads), RootMessage.Completed())),
								])
					},
					onNone: () =>
						Option.match(lazyEntryFor(entries, route), {
							onNone: () => stay(model),
							onSome: (lazyEntry) =>
								stay(model, [
									run("Preload", preloadLazyRoute(lazyEntry, route, envelope, nowMs)),
								]),
						}),
				}),
		},
	)

/** The root's `update`, over the registered pages. */
export const update = (model: RootModel, message: RootMessage, entries: ReadonlyArray<PageEntry>): Step => {
	switch (message._tag) {
		case "ChangedUrl":
			return changedUrl(model, message.href, entries)
		case "PoppedUrl": {
			// Back or Forward away from a page that blocks it: the URL goes back while it asks.
			const page = model.page
			if (page !== null && isLeavingEdits(page, message.href, entries))
				return andThen(
					stay(model, [run("RestoreUrl", navigateUrlBack(hrefOf(model.route)))]),
					(next) => held(next, page, message.href, true),
				)
			return changedUrl(model, message.href, entries)
		}
		case "ClickedInternalLink": {
			const page = model.page
			return page !== null && isLeavingEdits(page, message.href, entries)
				? held(model, page, message.href, false)
				: navigateTo(model, message.href, false, entries)
		}
		case "SucceededCheckSession":
			return signedIn(model, Session.SignedIn({ maybeOrgId: Option.some(message.orgId) }), entries)
		case "FailedCheckSession":
			return signedOut(model, entries)
		case "ChangedSelfHostedSession":
			return stay(model, [run("CheckSession", checkSession)])
		case "SignedIn":
			return andThen(
				navigateTo(
					{ ...model, session: Session.Resolving() },
					targetAfterSignIn(model.route),
					false,
					entries,
				),
				(next) => stay(next, [run("SaveSessionToken", saveToken(message.token))]),
			)
		case "CompletedSaveSessionToken":
			return stay(model, [run("CheckSession", checkSession)])
		case "CompletedLoadClerk":
			return appliedClerkSnapshot(
				{ ...model, clerk: ClerkPhase.Loaded() },
				message.snapshot,
				true,
				entries,
			)
		case "FailedLoadClerk":
			return signedOut({ ...model, clerk: ClerkPhase.Failed({ message: message.message }) }, entries)
		case "ChangedClerkSession":
			// Clerk emits on every token refresh and tab focus: an unchanged snapshot keeps the Model.
			return model.clerkSnapshot !== null && isSameClerkSnapshot(model.clerkSnapshot, message.snapshot)
				? stay(model)
				: appliedClerkSnapshot(model, message.snapshot, false, entries)
		case "ElapsedAuthSettle":
			return model.session._tag === "Resolving" ? signedOut(model, entries) : stay(model)
		case "SucceededLoadCustomer":
			return model.customer.orgId !== message.orgId
				? stay(model)
				: andThen(
						rememberedBilling(model, message.orgId, message.customer, message.readAtMs),
						(next) =>
							settledCustomer(
								next,
								message.orgId,
								CustomerData.Success({ data: message.customer }),
								entries,
								message.readAtMs,
							),
					)
		case "FailedLoadCustomer":
			// A failed re-read keeps the plan already read: it says nothing about the org.
			return model.customer.orgId === message.orgId && accessOf(model.customer) === "app"
				? stay(model)
				: settledCustomer(model, message.orgId, CustomerData.Failure({ error: "Failed" }), entries)
		case "ElapsedCustomerGrace":
			// A first visit's slow read no longer holds the app: render it as a known org would, in memory.
			return model.customer.orgId !== message.orgId || accessOf(model.customer) !== "loading"
				? stay(model)
				: settle(entries)({
						...model,
						knownToRenderApp: { ...model.knownToRenderApp, [message.orgId]: true },
					})
		case "ElapsedTrialRefresh":
			return refreshCustomer(model)
		case "LoadedSessionTimeRange":
			return model.sessionTimeRange?.orgId === message.orgId
				? syncSessionTimeRange({
						...model,
						sessionTimeRange: {
							orgId: message.orgId,
							value: message.value,
							nowMs: message.nowMs,
							isLoaded: true,
						},
					})
				: stay(model)
		case "WroteSessionTimeRange":
			return stay({
				...model,
				sessionTimeRange:
					model.sessionTimeRange === null
						? null
						: { ...model.sessionTimeRange, nowMs: message.nowMs },
			})
		case "ChangedTimeZonePreference":
			// Pages read the zone from their context: they re-resolve under the new one.
			return stay({ ...model, timeZone: message.timeZone })
		case "GotShellMessage":
			return shellMessage(model, message.message)
		case "GotToastMessage": {
			const toast = message.message
			if (toast._tag === "ClickedToastAction") return clickedToastAction(model, toast.toastId)
			return toast._tag === "EndedToastTransition"
				? foldToast(withoutToastActions(model, toast.toastId), toast)
				: foldToast(model, toast)
		}
		case "PageReported":
			return reported(model, message.islandKey, message.report, entries)
		case "EmittedTopbar":
			return stay(model, [run("DeliverTopbarEvent", publishToPage(message.islandKey, message.event))])
		case "ChangedPaletteOpen":
			return stay({ ...model, isPaletteOpen: message.isOpen })
		case "PickedPaletteLink":
			return update(
				{ ...model, isPaletteOpen: false },
				RootMessage.ClickedInternalLink({ href: message.href }),
				entries,
			)
		case "ClosedShortcuts":
			return stay({ ...model, isShortcutsOpen: false })
		case "StayedOnPage":
			return stay({ ...model, heldUrl: null })
		case "ConfirmedLeavePage": {
			const { heldUrl, page } = model
			// A second press while the dialog closes: the page stays, so its guard does too.
			if (heldUrl === null) return stay(model)
			// The guard drops first, so the root does not hold this navigation again.
			const left: RootModel = {
				...model,
				heldUrl: null,
				page: page === null ? null : { ...page, isBlocking: false },
			}
			return heldUrl.isPopped
				? stay(left, [run("ResumePop", resumePop)])
				: navigateTo(left, heldUrl.href, false, entries)
		}
		case "ChangedConnectOpen":
			return stay({ ...model, isConnectOpen: message.isOpen })
		case "ClosedSupportChannel":
			return stay({ ...model, isSupportChannelOpen: false })
		case "CompletedRestoreDashboardWidgets":
			return message.error === null
				? stay(model)
				: showToast(model, {
						type: "error",
						title: "Couldn't restore the widget",
						description: message.error,
					})
		case "IntendedLink":
			return Option.match(Preload.intended(model.preload, message.href), {
				onNone: () => stay(model),
				onSome: (preload) =>
					stay({ ...model, preload }, [
						run(
							"WaitPreloadDelay",
							waitPreloadDelay(message.href, preload.version, message.isImmediate),
						),
					]),
			})
		case "EndedLinkIntent":
			return stay({ ...model, preload: Preload.ended(model.preload, message.href) })
		case "ElapsedPreloadDelay":
			return Option.match(Preload.elapsed(model.preload, message.href, message.version), {
				onNone: () => stay(model),
				onSome: (preload) => preloadLink({ ...model, preload }, message.href, message.nowMs, entries),
			})
		case "LoadedPageChunk":
			return settle(entries)(model)
		case "FailedPageChunk": {
			if (model.session._tag === "Resolving" || model.route._tag !== message.routeTag)
				return stay(model)
			const next: RootModel = {
				...model,
				pageChunkLoad: PageChunkLoad.Failed({
					routeTag: message.routeTag,
					failure: message.failure,
				}),
			}
			return message.isStaleChunk && BUILT_COMMIT.length > 0 && !model.shell.isAppOutdated
				? foldShell(next, ShellMessage.CheckVersion())
				: stay(next)
		}
		case "RetriedPageChunk":
			return settle(entries)({ ...model, pageChunkLoad: PageChunkLoad.Idle() })
		case "Completed":
			return stay(model)
	}
}

/** A link's preload delay; a touch preloads at once. */
const waitPreloadDelay = (href: string, version: number, isImmediate: boolean) =>
	Effect.andThen(
		Effect.sleep(Duration.millis(isImmediate ? 0 : Preload.PRELOAD_DELAY_MS)),
		Effect.map(Clock.currentTimeMillis, (nowMs) =>
			RootMessage.ElapsedPreloadDelay({ href, version, nowMs }),
		),
	)

/** Goes to the entry a held Back or Forward was for: `RestoreUrl` pushed the page right after it. */
const resumePop = Effect.sync(() => {
	window.history.back()
	return RootMessage.Completed()
})

/** Puts the URL back without re-entering the route (a held Back). */
const navigateUrlBack = (href: string) =>
	Effect.sync(() => {
		window.history.pushState(null, "", href)
		return RootMessage.Completed()
	})
