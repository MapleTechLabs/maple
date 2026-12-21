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

import { recommendationPageSpec } from "../pages/recommendations"
import { listPage as servicesListPage } from "../pages/services"
import { RecommendationPage } from "../pages/recommendations/RecommendationPage"
import { defineNativePage } from "../island"
import { ClerkPhase, RootMessage, type RootModel, Session } from "./model"
import { commandNameOf } from "./commands"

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

test("native root: session and pages", () => {
	{
		// a signed-in session on a page's route opens that page's instance under the org
		const step = update(
			{ ...base, route: AppRoute.Home({ search: {} }), session: Session.Resolving() },
			RootMessage.SucceededCheckSession({ orgId: ORG }),
			entries,
		)
		expect.soft(step.model.session._tag).toBe("SignedIn")
		const opened = update(
			step.model,
			RootMessage.ChangedUrl({ href: "http://app.test/recommendations/drop-debug-logs" }),
			entries,
		)
		expect.soft(opened.model.page?.islandKey).toBe(ISLAND)
		expect.soft(opened.model.page?.breadcrumbs).toEqual(recommendationPageSpec.breadcrumbs)
	}
	{
		// a signed-out visit to a protected route is sent to sign-in and clears any held API trace
		const step = update(
			{
				...base,
				route: AppRoute.Home({ search: {} }),
				session: Session.Resolving(),
				shell: {
					...base.shell,
					lastApiTrace: {
						traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
						method: "GET",
						path: "/internal/traces",
						durationMs: 120,
						status: 200,
					},
				},
			},
			RootMessage.FailedCheckSession(),
			entries,
		)
		expect.soft(step.model.session._tag).toBe("SignedOut")
		expect.soft(step.model.shell.lastApiTrace).toBeNull()
		expect.soft(namesOf(step.commands)).toContain("ClearLastApiTrace")
		expect.soft(namesOf(step.commands)).toContain("ReplaceUrl")
	}
	{
		// entering /sign-in remounts the form; staying on it does not
		const signIn = update(entered(), RootMessage.ChangedUrl({ href: "http://app.test/sign-in" }), entries)
		expect.soft(signIn.model.signInVisit).toBe(1)
		const again = update(
			signIn.model,
			RootMessage.ChangedUrl({ href: "http://app.test/sign-in?redirect_url=%2F" }),
			entries,
		)
		expect.soft(again.model.signInVisit).toBe(1)
	}
})

test("native root: page reports", () => {
	{
		// a page toast with an action keeps the action for that instance; its button sends it back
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
		expect.soft(toasted.model.toasts.toasts.length).toBe(1)
		const toastId = Rec.keys(toasted.model.toastActions)[0] ?? ""
		expect.soft(toasted.model.toastActions[toastId]).toEqual({ islandKey: ISLAND, actionId: "undo" })
		const clicked = update(
			toasted.model,
			RootMessage.GotToastMessage({ message: Toast.Message.ClickedToastAction({ toastId }) }),
			entries,
		)
		expect.soft(namesOf(clicked.commands)).toContain("DeliverToastAction")
		const ended = update(
			toasted.model,
			RootMessage.GotToastMessage({ message: Toast.Message.EndedToastTransition({ toastId }) }),
			entries,
		)
		expect.soft(ended.model.toastActions).toEqual({})
	}
	{
		// a page with unsaved state holds a link and Back; its confirmed Leave goes past the guard
		const blocking = update(
			entered(),
			RootMessage.PageReported({ islandKey: ISLAND, report: { _tag: "Blocking", isBlocking: true } }),
			entries,
		).model
		expect
			.soft(
				namesOf(
					update(blocking, RootMessage.ClickedInternalLink({ href: "/logs" }), entries).commands,
				),
			)
			.toContain("HoldNavigation")
		expect
			.soft(
				namesOf(
					update(blocking, RootMessage.PoppedUrl({ href: "http://app.test/logs" }), entries)
						.commands,
				),
			)
			.toContain("RestoreUrl")
		const left = update(
			blocking,
			RootMessage.PageReported({
				islandKey: ISLAND,
				report: { _tag: "Leave", url: "/logs", isReplace: false },
			}),
			entries,
		)
		expect.soft(left.model.page?.isBlocking).toBe(false)
		expect.soft(namesOf(left.commands)).toContain("NavigateInternal")
	}
	{
		// a navigation request carries its toast and pushes the URL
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
		expect.soft(step.model.toasts.toasts.length).toBe(1)
		expect.soft(namesOf(step.commands)).toContain("ReplaceUrl")
	}
	{
		// a namespace pin request pins it in the shell for the org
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
		expect.soft(step.model.shell.pinnedNamespaces[ORG]).toBe("checkout")
	}
})

describe("native root: link intent preloads", () => {
	const href = "http://app.test/recommendations/drop-debug-logs"
	const intended = (model: RootModel) =>
		update(model, RootMessage.IntendedLink({ href, isImmediate: false }), entries)

	test("a hovered link waits out the delay once; leaving it cancels the preload", () => {
		{
			const first = intended(base)
			expect.soft(namesOf(first.commands)).toContain("WaitPreloadDelay")
			expect.soft(intended(first.model).commands).toEqual([])
			const left = update(first.model, RootMessage.EndedLinkIntent({ href }), entries)
			const version = first.model.preload.intents[href] ?? -1
			const late = update(
				left.model,
				RootMessage.ElapsedPreloadDelay({ href, version, nowMs: 0 }),
				entries,
			)
			expect.soft(late.commands).toEqual([])
		}
		{
			// the delay ran out on a link still intended: its page's preload runs
			const first = intended(base)
			const version = first.model.preload.intents[href] ?? -1
			const ran = update(
				first.model,
				RootMessage.ElapsedPreloadDelay({ href, version, nowMs: 0 }),
				entries,
			)
			expect.soft(namesOf(ran.commands)).toContain("Preload")
			expect.soft(ran.model.preload.intents[href]).toBeUndefined()
		}
	})
})

describe("native root: page revive", () => {
	const withServices = [...entries, servicesListPage.native]
	const go = (model: RootModel, path: string) =>
		update(model, RootMessage.ChangedUrl({ href: `http://app.test${path}` }), withServices)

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
})
