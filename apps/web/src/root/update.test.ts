// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The native root's update, as the Foldkit root's `update.test.ts` and `view.scene.test.ts` held the
// Foldkit root: session and redirects, page entry, page reports, toasts and the page guard.
import { OrgId } from "@maple/domain"
import * as Toast from "@maple/views/kit/toast.helpers"
import { Array as Arr, Option, Record as Rec } from "effect"
import { describe, expect, test, vi } from "vitest"

// The shell's favorites listener targets `window` at import; the root update never touches it here.
vi.hoisted(() => Object.assign(globalThis, { window: new EventTarget() }))
import { initCustomer } from "../pages/onboarding/model/plan-gate"
import { AppRoute } from "../route"
import { NO_RAILS } from "../outbox"
import { recommendationPageSpec } from "../pages/recommendations"
import { listPage as servicesListPage } from "../pages/services"
import { RecommendationPage } from "../pages/recommendations/RecommendationPage"
import { defineNativePage } from "../island"
import { ClerkPhase, RootMessage, type RootModel, Session } from "./model"
import { commandNameOf } from "./commands"
import { ShellMessage } from "./shell/message"
import { initPreload } from "./preload"
import { initShell } from "./shell/state"
import type { RootCommand } from "./steps"
import { update } from "./update"
import { boundPagesOf } from "./view"

const entries = [defineNativePage("Recommendation", RecommendationPage, recommendationPageSpec).native]

const ORG = OrgId.make("org_acme")
const RECOMMENDATION = AppRoute.Recommendation({ recommendationKey: "drop-debug-logs" })

const base: RootModel = {
	route: RECOMMENDATION,
	session: Session.SignedIn({ maybeOrgId: Option.some(ORG) }),
	clerk: ClerkPhase.Unused(),
	clerkSnapshot: null,
	customer: initCustomer(),
	knownToRenderApp: {},
	sessionTimeRange: { orgId: ORG, value: {}, nowMs: 0, isLoaded: true },
	timeZone: "UTC",
	shell: initShell({ isMobile: false, theme: "light", pinnedNamespaces: {}, dashboardFavorites: [] }),
	toasts: Toast.init("toasts"),
	toastActions: {},
	toastRootActions: {},
	page: null,
	parked: [],
	signInVisit: 0,
	isPaletteOpen: false,
	isShortcutsOpen: false,
	isConnectOpen: false,
	isSupportChannelOpen: false,
	preload: initPreload(),
}

const ISLAND = `Recommendation|drop-debug-logs|${ORG}`

/** The names of the Commands a step runs. */
const namesOf = (commands: ReadonlyArray<RootCommand>): ReadonlyArray<string> =>
	Arr.map(commands, commandNameOf)

const entered = (): RootModel =>
	update(
		{ ...base, route: AppRoute.Home({ search: {} }) },
		RootMessage.ChangedUrl({ href: "http://app.test/recommendations/drop-debug-logs" }),
		entries,
	).model

describe("native root: session and pages", () => {
	test("a signed-in session on a page's route opens that page's instance under the org", () => {
		const step = update(
			{ ...base, route: AppRoute.Home({ search: {} }), session: Session.Resolving() },
			RootMessage.SucceededCheckSession({ orgId: ORG }),
			entries,
		)
		expect(step.model.session._tag).toBe("SignedIn")
		const opened = update(
			step.model,
			RootMessage.ChangedUrl({ href: "http://app.test/recommendations/drop-debug-logs" }),
			entries,
		)
		expect(opened.model.page?.islandKey).toBe(ISLAND)
		expect(opened.model.page?.breadcrumbs).toEqual(recommendationPageSpec.breadcrumbs)
	})

	test("a signed-out visit to a protected route is sent to sign-in", () => {
		const step = update(
			{ ...base, route: AppRoute.Home({ search: {} }), session: Session.Resolving() },
			RootMessage.FailedCheckSession(),
			entries,
		)
		expect(step.model.session._tag).toBe("SignedOut")
		expect(namesOf(step.commands)).toContain("ReplaceUrl")
	})

	test("entering /sign-in remounts the form; staying on it does not", () => {
		const signIn = update(entered(), RootMessage.ChangedUrl({ href: "http://app.test/sign-in" }), entries)
		expect(signIn.model.signInVisit).toBe(1)
		const again = update(
			signIn.model,
			RootMessage.ChangedUrl({ href: "http://app.test/sign-in?redirect_url=%2F" }),
			entries,
		)
		expect(again.model.signInVisit).toBe(1)
	})

	test("leaving the page's route drops it", () => {
		const left = update(
			entered(),
			RootMessage.ChangedUrl({ href: "http://app.test/no-such-page" }),
			entries,
		)
		expect(left.model.page).toBeNull()
	})
})

describe("native root: page reports", () => {
	test("the open page's breadcrumbs, source, rails and top bar reach the chrome; another instance's do not", () => {
		const model = entered()
		const crumbs = [{ label: "Ingestion", href: "/ingestion" }, { label: "Drop debug logs" }]
		const reported = update(
			model,
			RootMessage.PageReported({ islandKey: ISLAND, report: { _tag: "Breadcrumbs", entries: crumbs } }),
			entries,
		)
		expect(reported.model.page?.breadcrumbs).toEqual(crumbs)
		const stray = update(
			model,
			RootMessage.PageReported({
				islandKey: "Other|x|org_acme",
				report: { _tag: "Breadcrumbs", entries: crumbs },
			}),
			entries,
		)
		expect(stray.model.page?.breadcrumbs).toEqual(recommendationPageSpec.breadcrumbs)
		const rails = update(
			model,
			RootMessage.PageReported({
				islandKey: ISLAND,
				report: { _tag: "Rails", rails: { filters: null, right: true } },
			}),
			entries,
		)
		expect(rails.model.page?.rails).toEqual({ filters: null, right: true })
		expect(model.page?.rails).toEqual(NO_RAILS)
	})

	test("a page toast with an action keeps the action for that instance; its button sends it back", () => {
		const model = entered()
		const toasted = update(
			model,
			RootMessage.PageReported({
				islandKey: ISLAND,
				report: {
					_tag: "Toast",
					toast: {
						type: "success",
						title: "Rule saved",
						description: "",
						action: { label: "Undo", actionId: "undo" },
					},
				},
			}),
			entries,
		)
		expect(toasted.model.toasts.toasts.length).toBe(1)
		const toastId = Rec.keys(toasted.model.toastActions)[0] ?? ""
		expect(toasted.model.toastActions[toastId]).toEqual({ islandKey: ISLAND, actionId: "undo" })
		const clicked = update(
			toasted.model,
			RootMessage.GotToastMessage({ message: Toast.Message.ClickedToastAction({ toastId }) }),
			entries,
		)
		expect(namesOf(clicked.commands)).toContain("DeliverToastAction")
		const ended = update(
			toasted.model,
			RootMessage.GotToastMessage({ message: Toast.Message.EndedToastTransition({ toastId }) }),
			entries,
		)
		expect(ended.model.toastActions).toEqual({})
	})

	test("a page with unsaved state holds a link and Back; its confirmed Leave goes past the guard", () => {
		const blocking = update(
			entered(),
			RootMessage.PageReported({ islandKey: ISLAND, report: { _tag: "Blocking", isBlocking: true } }),
			entries,
		).model
		expect(
			namesOf(update(blocking, RootMessage.ClickedInternalLink({ href: "/logs" }), entries).commands),
		).toContain("HoldNavigation")
		expect(
			namesOf(
				update(blocking, RootMessage.PoppedUrl({ href: "http://app.test/logs" }), entries).commands,
			),
		).toContain("RestoreUrl")
		const left = update(
			blocking,
			RootMessage.PageReported({
				islandKey: ISLAND,
				report: { _tag: "Leave", url: "/logs", isReplace: false },
			}),
			entries,
		)
		expect(left.model.page?.isBlocking).toBe(false)
		expect(namesOf(left.commands)).toContain("NavigateInternal")
	})

	test("a navigation request carries its toast and pushes the URL", () => {
		const step = update(
			entered(),
			RootMessage.PageReported({
				islandKey: ISLAND,
				report: {
					_tag: "Request",
					out: {
						_tag: "RequestedNavigation",
						url: "/settings",
						isReplace: true,
						toast: { type: "success", title: "Saved", description: "" },
					},
				},
			}),
			entries,
		)
		expect(step.model.toasts.toasts.length).toBe(1)
		expect(namesOf(step.commands)).toContain("ReplaceUrl")
	})

	test("a namespace pin request pins it in the shell for the org", () => {
		const step = update(
			entered(),
			RootMessage.PageReported({
				islandKey: ISLAND,
				report: {
					_tag: "Request",
					out: { _tag: "RequestedNamespacePin", maybeNamespace: Option.some("checkout") },
				},
			}),
			entries,
		)
		expect(step.model.shell.pinnedNamespaces[ORG]).toBe("checkout")
	})
})

describe("native root: shell dialogs", () => {
	test("Search and ⌘K open the palette; a navigation closes the menus and Connect", () => {
		const model = entered()
		expect(
			update(model, RootMessage.GotShellMessage({ message: ShellMessage.ClickedSearch() }), entries)
				.model.isPaletteOpen,
		).toBe(true)
		const connected = update(model, RootMessage.ChangedConnectOpen({ isOpen: true }), entries).model
		const moved = update(
			connected,
			RootMessage.ChangedUrl({ href: "http://app.test/recommendations/other" }),
			entries,
		)
		expect(moved.model.isConnectOpen).toBe(false)
	})

	test("the Support channel item closes the menu and opens the dialog", () => {
		const step = update(
			entered(),
			RootMessage.GotShellMessage({ message: ShellMessage.ClickedSupportChannel() }),
			entries,
		)
		expect(step.model.isSupportChannelOpen).toBe(true)
		expect(Option.isNone(step.model.shell.openMenu)).toBe(true)
	})
})

describe("native root: link intent preloads", () => {
	const href = "http://app.test/recommendations/drop-debug-logs"
	const intended = (model: RootModel) =>
		update(model, RootMessage.IntendedLink({ href, isImmediate: false }), entries)

	test("a hovered link waits out the delay once; leaving it cancels the preload", () => {
		const first = intended(base)
		expect(namesOf(first.commands)).toContain("WaitPreloadDelay")
		expect(intended(first.model).commands).toEqual([])
		const left = update(first.model, RootMessage.EndedLinkIntent({ href }), entries)
		const version = first.model.preload.intents[href] ?? -1
		const late = update(left.model, RootMessage.ElapsedPreloadDelay({ href, version, nowMs: 0 }), entries)
		expect(late.commands).toEqual([])
	})

	test("the delay ran out on a link still intended: its page's preload runs", () => {
		const first = intended(base)
		const version = first.model.preload.intents[href] ?? -1
		const ran = update(first.model, RootMessage.ElapsedPreloadDelay({ href, version, nowMs: 0 }), entries)
		expect(namesOf(ran.commands)).toContain("Preload")
		expect(ran.model.preload.intents[href]).toBeUndefined()
	})
})

describe("native root: page revive", () => {
	const withServices = [...entries, servicesListPage.native]
	const go = (model: RootModel, path: string) =>
		update(model, RootMessage.ChangedUrl({ href: `http://app.test${path}` }), withServices)

	test("a revivable page left is parked with its chrome; going back revives it and tells it so", () => {
		const onServices = go(base, "/services").model
		const servicesKey = onServices.page?.islandKey ?? ""
		const reported = update(
			onServices,
			RootMessage.PageReported({
				islandKey: servicesKey,
				report: { _tag: "Breadcrumbs", entries: [{ label: "Services (2)" }] },
			}),
			withServices,
		).model
		const away = go(reported, "/recommendations/drop-debug-logs")
		expect(Arr.map(away.model.parked, (page) => page.islandKey)).toContain(servicesKey)
		const back = go(away.model, "/services")
		expect(back.model.page?.islandKey).toBe(servicesKey)
		expect(back.model.page?.breadcrumbs).toEqual([{ label: "Services (2)" }])
		expect(namesOf(back.commands)).toContain("PublishRevived")
		expect(Arr.map(back.model.parked, (page) => page.islandKey)).not.toContain(servicesKey)
	})

	test("a revivable page stays bound while open or parked, and its binding ends once it is neither", () => {
		const onServices = go(base, "/services").model
		const servicesKey = onServices.page?.islandKey ?? ""
		expect(Rec.keys(boundPagesOf(onServices, withServices))).toEqual([servicesKey])
		const away = go(onServices, "/recommendations/drop-debug-logs").model
		expect(away.page?.islandKey).toBe(ISLAND)
		// The recommendation page does not revive, so only the parked services page is bound.
		expect(Rec.keys(boundPagesOf(away, withServices))).toEqual([servicesKey])
		// Parked, it is drawn from the route it last showed, not the open one.
		expect(Arr.map(away.parked, (page) => page.route._tag)).toEqual(["Services"])
		expect(Rec.keys(boundPagesOf({ ...away, parked: [] }, withServices))).toEqual([])
	})

	test("a page that does not revive is not parked", () => {
		const away = go(go(base, "/recommendations/drop-debug-logs").model, "/services")
		expect(Arr.map(away.model.parked, (page) => page.islandKey)).not.toContain(
			`Recommendation|drop-debug-logs|${ORG}`,
		)
		expect(namesOf(go(away.model, "/recommendations/drop-debug-logs").commands)).not.toContain(
			"PublishRevived",
		)
	})
})

describe("native root: the palette", () => {
	test("a picked page closes the palette and opens the page", () => {
		const step = update(
			{ ...base, isPaletteOpen: true },
			RootMessage.PickedPaletteLink({ href: "/recommendations/drop-debug-logs" }),
			entries,
		)
		expect(step.model.isPaletteOpen).toBe(false)
		expect(namesOf(step.commands)).toContain("NavigateInternal")
	})
})
