// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The native root's `update` (pure): the Foldkit root's `update.ts` for the session, the route, the
 * shell and toasts, with native pages' reports in place of `PageOutMessage`s.
 */
import { Effect, Option, Schema } from "effect"
import { fromString as urlFromString } from "foldkit/url"
import { getActivePlan, hasSelectedPlan } from "../../page/kit/billing/plan-gating"
import { accessOf, customerOf, CustomerData, type CustomerSlot } from "../../page/onboarding/plan-gate"
import { isClerkAuthEnabled } from "../../platform/auth-mode"
import { ClerkSnapshot } from "../../platform/clerk"
import { identityOf, isSameIdentity, type SessionIdentity } from "../../platform/session-identity"
import { hrefOf, isPublicRoute, urlToAppRoute } from "../../route"
import * as Shell from "../../shell"
import { Menu } from "../../shell/message"
import { type IslandReport } from "../outbox"
import {
	checkSession,
	identify,
	publishToPage,
	reconnectOrgCollections,
	restoreDashboardWidgets,
	run,
	saveToken,
	savePlanKnown,
	waitForAuthSettle,
} from "./commands"
import { ClerkPhase, RootMessage, type RootModel, Session } from "./model"
import type { NativePageEntry } from "./pages"
import {
	andThen,
	foldShell,
	foldToast,
	foldTooltip,
	navigateTo,
	refreshCustomer,
	settle,
	showToast,
	type Step,
	stay,
	syncSessionTimeRange,
	withoutToastActions,
} from "./steps"
import { targetAfterSignIn } from "./session"

const isSameClerkSnapshot = Schema.toEquivalence(ClerkSnapshot)

/** A new URL: the route and the page it enters. Leaving `/sign-in` and back remounts its form. */
const changedUrl = (model: RootModel, href: string, entries: ReadonlyArray<NativePageEntry>): Step =>
	Option.match(urlFromString(href), {
		onNone: () => stay(model),
		onSome: (url) => {
			const route = urlToAppRoute(url)
			if (hrefOf(route) === hrefOf(model.route) && route._tag === model.route._tag) return stay(model)
			const isEnteringSignIn = route._tag === "SignIn" && model.route._tag !== "SignIn"
			const routed: RootModel = {
				...model,
				route,
				signInVisit: isEnteringSignIn ? model.signInVisit + 1 : model.signInVisit,
				isConnectOpen: false,
			}
			const shelled = foldShell(routed, Shell.Message.DismissedMenu(), entries)
			const shell = Shell.routeChanged(model.route._tag === route._tag, true)(shelled.model.shell)
			const withShell = andThen(shelled, (next) => ({
				model: { ...next, shell: shell.model },
				commands: [],
			}))
			return andThen(withShell, settle(entries))
		},
	})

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

const signedIn = (
	model: RootModel,
	maybeOrgId: RootModel["session"],
	entries: ReadonlyArray<NativePageEntry>,
) => settle(entries)({ ...model, session: maybeOrgId })

const signedOut = (model: RootModel, entries: ReadonlyArray<NativePageEntry>) =>
	settle(entries)({ ...model, session: Session.SignedOut() })

/** `useClerkAuthSettled`: a signed-out first answer waits for a refreshing session, except on public pages. */
const appliedClerkSnapshot = (
	previous: RootModel,
	snapshot: ClerkSnapshot,
	isFirstAnswer: boolean,
	entries: ReadonlyArray<NativePageEntry>,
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

/** A customer read for the current org settled: remember the access, then re-run the gates. */
const settledCustomer = (
	model: RootModel,
	orgId: string,
	data: CustomerSlot["data"],
	entries: ReadonlyArray<NativePageEntry>,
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
	entries: ReadonlyArray<NativePageEntry>,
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
				: withPage({ isBlocking: report.isBlocking })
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

const requested = (model: RootModel, out: PageRequest, entries: ReadonlyArray<NativePageEntry>): Step => {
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
			return foldShell(
				model,
				Shell.Message.ClickedNamespace({ maybeNamespace: out.maybeNamespace }),
				entries,
			)
		case "RequestedInfraSurfaces":
			return foldShell(model, Shell.Message.RequestedInfraSurfaces(), entries)
		case "RequestedRailSheetClose":
			return foldShell(model, Shell.Message.ClosedRailSheets(), entries)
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
			Effect.map(
				restoreDashboardWidgets(rootAction.orgId, rootAction.dashboardId, rootAction.widgets),
				(error) => RootMessage.CompletedRestoreDashboardWidgets({ error }),
			),
		),
	])
}

/** The shell's own keys and menu items that open the root's dialogs; the rest is the shell's. */
const shellMessage = (
	model: RootModel,
	message: Shell.Message,
	entries: ReadonlyArray<NativePageEntry>,
): Step => {
	switch (message._tag) {
		case "ClickedSearch":
		case "PressedPaletteShortcut":
			return stay({ ...model, isPaletteOpen: true })
		case "PressedShortcutsKey":
			return stay({ ...model, isShortcutsOpen: true })
		case "ClickedKeyboardShortcuts":
			return foldShell({ ...model, isShortcutsOpen: true }, Shell.Message.DismissedMenu(), entries)
		case "ClickedSupportChannel":
			return foldShell({ ...model, isSupportChannelOpen: true }, Shell.Message.DismissedMenu(), entries)
		default:
			return foldShell(model, message, entries)
	}
}

/** The sidebar's Clerk switcher opened: read the namespaces its submenu lists, as the shell's menu does. */
const openedOrgMenu = (model: RootModel, entries: ReadonlyArray<NativePageEntry>): Step =>
	andThen(foldShell(model, Shell.Message.ClickedMenuTrigger({ menu: Menu.Org() }), entries), (next) =>
		foldShell(next, Shell.Message.DismissedMenu(), entries),
	)

/** The root's `update`, over the registered pages. */
export const update = (
	model: RootModel,
	message: RootMessage,
	entries: ReadonlyArray<NativePageEntry>,
): Step => {
	switch (message._tag) {
		case "ChangedUrl":
			return changedUrl(model, message.href, entries)
		case "PoppedUrl": {
			// Back or Forward away from a page that blocks it: the URL goes back while it asks.
			const page = model.page
			if (page !== null && page.isBlocking)
				return stay(model, [
					run("RestoreUrl", navigateUrlBack(hrefOf(model.route))),
					run(
						"HoldNavigation",
						publishToPage(page.islandKey, { _tag: "BlockedNavigation", url: message.href }),
					),
				])
			return changedUrl(model, message.href, entries)
		}
		case "ClickedInternalLink": {
			const page = model.page
			return page !== null && page.isBlocking
				? stay(model, [
						run(
							"HoldNavigation",
							publishToPage(page.islandKey, { _tag: "BlockedNavigation", url: message.href }),
						),
					])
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
			return settledCustomer(
				model,
				message.orgId,
				CustomerData.Success({ data: message.customer }),
				entries,
				message.readAtMs,
			)
		case "FailedLoadCustomer":
			return settledCustomer(model, message.orgId, CustomerData.Failure({ error: "Failed" }), entries)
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
			return shellMessage(model, message.message, entries)
		case "GotToastMessage": {
			const toast = message.message
			if (toast._tag === "ClickedToastAction") return clickedToastAction(model, toast.toastId)
			return toast._tag === "EndedToastTransition"
				? foldToast(withoutToastActions(model, toast.toastId), toast)
				: foldToast(model, toast)
		}
		case "GotTooltipMessage":
			return foldTooltip(model, message.message)
		case "PageReported":
			return reported(model, message.islandKey, message.report, entries)
		case "EmittedTopbar":
			return stay(model, [run("DeliverTopbarEvent", publishToPage(message.islandKey, message.event))])
		case "MeasuredMenuPopup":
			return Option.match(model.shell.openMenu, {
				onNone: () => stay(model),
				onSome: ({ menu }) =>
					foldShell(
						model,
						Shell.Message.MeasuredMenuPopup({ menu, position: message.position }),
						entries,
					),
			})
		case "ChangedPaletteOpen":
			return stay({ ...model, isPaletteOpen: message.isOpen })
		case "ClosedShortcuts":
			return stay({ ...model, isShortcutsOpen: false })
		case "ChangedConnectOpen":
			return stay({ ...model, isConnectOpen: message.isOpen })
		case "ClosedSupportChannel":
			return stay({ ...model, isSupportChannelOpen: false })
		case "PickedNamespace":
			return foldShell(
				model,
				Shell.Message.ClickedNamespace({ maybeNamespace: message.maybeNamespace }),
				entries,
			)
		case "OpenedOrgMenu":
			return openedOrgMenu(model, entries)
		case "CompletedRestoreDashboardWidgets":
			return message.error === null
				? stay(model)
				: showToast(model, {
						type: "error",
						title: "Couldn't restore the widget",
						description: message.error,
					})
		case "Completed":
			return stay(model)
	}
}

/** Puts the URL back without re-entering the route (a held Back). */
const navigateUrlBack = (href: string) =>
	Effect.sync(() => {
		window.history.pushState(null, "", href)
		return RootMessage.Completed()
	})

/** `isClerkAuthEnabled` and `hasSelectedPlan` for the view. */
export { hasSelectedPlan, isClerkAuthEnabled }
