// The native root's update, as the Foldkit root's `update.test.ts` and `view.scene.test.ts` held the
// Foldkit root: session and redirects, page entry, page reports, toasts and the page guard.
import { OrgId } from "@maple/domain"
import { BillingCustomer, BillingSubscription } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import * as Toast from "@maple/views/kit/toast.helpers"
import { Array as Arr, Effect, Option, Record as Rec } from "effect"
import { describe, expect, test, vi } from "vitest"

// The shell's favorites listener targets `window` at import; the root update never touches it here.
vi.hoisted(() => Object.assign(globalThis, { window: new EventTarget() }))
import { accessOf, CustomerData, initCustomer } from "../pages/onboarding/model/plan-gate"
import { AppRoute } from "../route"

import { recommendationPageSpec } from "../pages/recommendations"
import { listPage as servicesListPage } from "../pages/services"
import { RecommendationPage } from "../pages/recommendations/RecommendationPage"
import { defineNativePage } from "../island"
import { ClerkPhase, PageChunkLoad, RootMessage, type RootModel, Session } from "./model"
import { commandNameOf, loadPageChunk } from "./commands"
import { lazyModule, lazyPage, type PageEntry } from "./pages"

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
	pageChunkLoad: PageChunkLoad.Idle(),
	parked: [],
	signInVisit: 0,
	isPaletteOpen: false,
	isShortcutsOpen: false,
	isConnectOpen: false,
	isSupportChannelOpen: false,
	heldUrl: null,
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
		expect.soft(namesOf(step.commands)).toContain("ClearRememberedBilling")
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
		// a page that gave the root its words: the root asks, stays, or leaves for the held URL
		const link = RootMessage.ClickedInternalLink({ href: "/logs" })
		const prompting = update(
			entered(),
			RootMessage.PageReported({
				islandKey: ISLAND,
				report: { _tag: "Blocking", isBlocking: true, leavePrompt: "Leave?" },
			}),
			entries,
		).model
		const asked = update(prompting, link, entries)
		expect.soft(asked.model.heldUrl?.href).toBe("/logs")
		expect.soft(namesOf(asked.commands)).toEqual([])
		const back = update(prompting, RootMessage.PoppedUrl({ href: "http://app.test/logs" }), entries)
		expect.soft(back.model.heldUrl?.href).toBe("http://app.test/logs")
		expect.soft(namesOf(back.commands)).toEqual(["RestoreUrl"])
		// Leaving after Back goes back; a push would put the form behind the page it leads to.
		const popped = update(back.model, RootMessage.ConfirmedLeavePage(), entries)
		expect.soft(popped.model.page?.isBlocking).toBe(false)
		expect.soft(namesOf(popped.commands)).toEqual(["ResumePop"])
		const stayed = update(asked.model, RootMessage.StayedOnPage(), entries).model
		expect.soft(stayed.heldUrl).toBeNull()
		const late = update(stayed, RootMessage.ConfirmedLeavePage(), entries)
		expect.soft(late.model.page?.isBlocking).toBe(true)
		expect.soft(update(stayed, link, entries).model.heldUrl?.href).toBe("/logs")
		const left = update(asked.model, RootMessage.ConfirmedLeavePage(), entries)
		expect.soft(left.model.heldUrl).toBeNull()
		expect.soft(left.model.page?.isBlocking).toBe(false)
		expect.soft(namesOf(left.commands)).toContain("NavigateInternal")
		// Its own URL with another query keeps the page, so nothing is lost and nothing is asked.
		const within = update(
			prompting,
			RootMessage.ClickedInternalLink({ href: "/recommendations/drop-debug-logs?tab=logs" }),
			entries,
		)
		expect.soft(within.model.heldUrl).toBeNull()
		expect.soft(namesOf(within.commands)).toContain("NavigateInternal")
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

describe("native root: lazy route loading", () => {
	const recommendationEntry = entries[0]!
	const servicesEntry = servicesListPage.native

	test("navigating to an unloaded lazy route loads its chunk once, then mounts synchronously", async () => {
		let imports = 0
		const lazyRec = lazyPage(["Recommendation"], async () => {
			imports += 1
			return recommendationEntry
		})
		const lazyEntries: ReadonlyArray<PageEntry> = [lazyRec]

		// First navigation requests the chunk and marks pageChunkLoad as Loading.
		const navigating = update(
			{ ...base, route: AppRoute.Home({ search: {} }) },
			RootMessage.ChangedUrl({ href: "http://app.test/recommendations/drop-debug-logs" }),
			lazyEntries,
		)
		expect(navigating.model.page).toBeNull()
		expect(navigating.model.pageChunkLoad).toEqual(PageChunkLoad.Loading({ routeTag: "Recommendation" }))
		expect(namesOf(navigating.commands)).toContain("LoadPageChunk")

		// Re-settling while still loading does not issue duplicate LoadPageChunk work.
		const duplicate = update(navigating.model, RootMessage.Completed(), lazyEntries)
		expect(duplicate.commands).toEqual([])

		// Resolve the lazy chunk and notify the root: the page mounts and load state resets to Idle.
		const loaded = await lazyRec.load()
		expect(loaded).toEqual([recommendationEntry])
		expect(imports).toBe(1)

		const mounted = update(
			navigating.model,
			RootMessage.LoadedPageChunk({ routeTag: "Recommendation" }),
			lazyEntries,
		)
		expect(mounted.model.page?.islandKey).toBe(ISLAND)
		expect(mounted.model.pageChunkLoad).toEqual(PageChunkLoad.Idle())

		// Subsequent navigation to the same lazy route mounts synchronously without LoadPageChunk.
		const away = update(
			mounted.model,
			RootMessage.ChangedUrl({ href: "http://app.test/not-a-page" }),
			lazyEntries,
		)
		const back = update(
			away.model,
			RootMessage.ChangedUrl({ href: "http://app.test/recommendations/drop-debug-logs" }),
			lazyEntries,
		)
		expect(back.model.page?.islandKey).toBe(ISLAND)
		expect(back.model.pageChunkLoad).toEqual(PageChunkLoad.Idle())
		expect(namesOf(back.commands)).not.toContain("LoadPageChunk")
		expect(imports).toBe(1)
	})

	test("hover/intent preloading warms a lazy chunk so clicking mounts synchronously with zero loading state", async () => {
		let imports = 0
		const lazyRec = lazyPage(["Recommendation"], async () => {
			imports += 1
			return recommendationEntry
		})
		const lazyEntries: ReadonlyArray<PageEntry> = [lazyRec]
		const href = "http://app.test/recommendations/drop-debug-logs"

		const hovered = update(
			{ ...base, route: AppRoute.Home({ search: {} }) },
			RootMessage.IntendedLink({ href, isImmediate: false }),
			lazyEntries,
		)
		const version = hovered.model.preload.intents[href] ?? -1
		const preloading = update(
			hovered.model,
			RootMessage.ElapsedPreloadDelay({ href, version, nowMs: 0 }),
			lazyEntries,
		)
		expect(namesOf(preloading.commands)).toContain("Preload")

		// Once the preloaded chunk settles, navigating mounts immediately with no LoadPageChunk.
		await lazyRec.load()
		expect(imports).toBe(1)
		const clicked = update(preloading.model, RootMessage.ChangedUrl({ href }), lazyEntries)
		expect(clicked.model.page?.islandKey).toBe(ISLAND)
		expect(clicked.model.pageChunkLoad).toEqual(PageChunkLoad.Idle())
		expect(namesOf(clicked.commands)).not.toContain("LoadPageChunk")
	})

	test("a revivable lazy page stays parked and bound across another lazy route load and revives on Back", async () => {
		const lazyServices = lazyPage(["Services"], async () => servicesEntry)
		const lazyRec = lazyPage(["Recommendation"], async () => recommendationEntry)
		const lazyEntries: ReadonlyArray<PageEntry> = [lazyServices, lazyRec]

		// Load and open Services.
		await lazyServices.load()
		const onServices = update(
			{ ...base, route: AppRoute.Home({ search: {} }) },
			RootMessage.ChangedUrl({ href: "http://app.test/services" }),
			lazyEntries,
		).model
		const servicesKey = onServices.page?.islandKey ?? ""
		expect(Rec.keys(boundPagesOf(onServices, lazyEntries))).toEqual([servicesKey])

		// Navigate to unloaded Recommendation: Services parks immediately and remains bound while loading.
		const loadingRec = update(
			onServices,
			RootMessage.ChangedUrl({ href: "http://app.test/recommendations/drop-debug-logs" }),
			lazyEntries,
		)
		expect(loadingRec.model.page).toBeNull()
		expect(Arr.map(loadingRec.model.parked, (page) => page.islandKey)).toEqual([servicesKey])
		expect(Rec.keys(boundPagesOf(loadingRec.model, lazyEntries))).toEqual([servicesKey])

		// Finish loading Recommendation: Services stays parked and bound.
		await lazyRec.load()
		const onRec = update(
			loadingRec.model,
			RootMessage.LoadedPageChunk({ routeTag: "Recommendation" }),
			lazyEntries,
		).model
		expect(onRec.page?.islandKey).toBe(ISLAND)
		expect(Rec.keys(boundPagesOf(onRec, lazyEntries))).toEqual([servicesKey])

		// Back to Services revives synchronously with PublishRevived and no LoadPageChunk.
		const back = update(onRec, RootMessage.ChangedUrl({ href: "http://app.test/services" }), lazyEntries)
		expect(back.model.page?.islandKey).toBe(servicesKey)
		expect(namesOf(back.commands)).toContain("PublishRevived")
		expect(namesOf(back.commands)).not.toContain("LoadPageChunk")
	})

	test("chunk load failure records Failed state, ignores stale failures, and recovers cleanly on retry", async () => {
		let attempts = 0
		const lazyRec = lazyPage(["Recommendation"], async () => {
			attempts += 1
			if (attempts === 1) throw new Error("Failed to fetch dynamically imported module")
			return recommendationEntry
		})
		const lazyEntries: ReadonlyArray<PageEntry> = [lazyRec]

		const navigating = update(
			{ ...base, route: AppRoute.Home({ search: {} }) },
			RootMessage.ChangedUrl({ href: "http://app.test/recommendations/drop-debug-logs" }),
			lazyEntries,
		)
		const firstOutcome = await Effect.runPromise(loadPageChunk("Recommendation", lazyRec))
		expect(firstOutcome._tag).toBe("FailedPageChunk")
		if (firstOutcome._tag !== "FailedPageChunk") return
		expect(firstOutcome.isStaleChunk).toBe(true)
		expect(firstOutcome.failure.code).toBe("stale_chunk")

		// Stale failure for a different route is ignored.
		const ignored = update(
			navigating.model,
			RootMessage.FailedPageChunk({
				routeTag: "Services",
				failure: firstOutcome.failure,
				isStaleChunk: true,
			}),
			lazyEntries,
		)
		expect(ignored.model.pageChunkLoad).toEqual(PageChunkLoad.Loading({ routeTag: "Recommendation" }))

		// Active route records Failed state; navigating elsewhere clears it.
		const failed = update(navigating.model, firstOutcome, lazyEntries)
		expect(failed.model.pageChunkLoad).toEqual(
			PageChunkLoad.Failed({ routeTag: "Recommendation", failure: firstOutcome.failure }),
		)

		// RetriedPageChunk resets to Loading and re-issues LoadPageChunk.
		const retrying = update(failed.model, RootMessage.RetriedPageChunk(), lazyEntries)
		expect(retrying.model.pageChunkLoad).toEqual(PageChunkLoad.Loading({ routeTag: "Recommendation" }))
		expect(namesOf(retrying.commands)).toContain("LoadPageChunk")

		// Second attempt succeeds because the failed inflight promise was evicted.
		const secondOutcome = await Effect.runPromise(loadPageChunk("Recommendation", lazyRec))
		expect(secondOutcome).toEqual(RootMessage.LoadedPageChunk({ routeTag: "Recommendation" }))
		const recovered = update(retrying.model, secondOutcome, lazyEntries)
		expect(recovered.model.page?.islandKey).toBe(ISLAND)
		expect(recovered.model.pageChunkLoad).toEqual(PageChunkLoad.Idle())
		expect(attempts).toBe(2)
	})

	test("lazyModule deduplicates concurrent loads and evicts failed promises", async () => {
		let calls = 0
		const mod = lazyModule(async () => {
			calls += 1
			if (calls === 1) throw new Error("network down")
			return "ok"
		})
		await expect(mod.load()).rejects.toThrow("network down")
		expect(mod.peek()).toBeUndefined()

		const [a, b] = await Promise.all([mod.load(), mod.load()])
		expect(a).toBe("ok")
		expect(b).toBe("ok")
		expect(mod.peek()).toBe("ok")
		expect(calls).toBe(2)

		// Failure while session is Resolving stays Idle so post-auth settle retries cleanly.
		const resolving = update(
			{ ...base, session: Session.Resolving() },
			RootMessage.FailedPageChunk({
				routeTag: "Recommendation",
				failure: toLoadFailure(new Error("offline")),
				isStaleChunk: false,
			}),
			[lazyPage(["Recommendation"], async () => recommendationEntry)],
		)
		expect(resolving.model.pageChunkLoad).toEqual(PageChunkLoad.Idle())
	})
})

test("a failed customer read keeps a plan already read, and lets an org without one through", () => {
	const accessAfterFailure = (subscriptions: ReadonlyArray<BillingSubscription>) =>
		accessOf(
			update(
				{
					...base,
					customer: {
						orgId: ORG,
						data: CustomerData.Success({ data: new BillingCustomer({ id: ORG, subscriptions }) }),
					},
				},
				RootMessage.FailedLoadCustomer({ orgId: ORG }),
				entries,
			).model.customer,
		)
	expect(accessAfterFailure([new BillingSubscription({ planId: "trial", status: "active" })])).toBe("app")
	expect(accessAfterFailure([])).toBe("unknown")
})

test("a billing banner is remembered for the next visit, and forgotten once billing has nothing to say", () => {
	const read = (model: RootModel, status: string, readAtMs: number) =>
		update(
			model,
			RootMessage.SucceededLoadCustomer({
				orgId: ORG,
				customer: new BillingCustomer({
					id: ORG,
					subscriptions: [new BillingSubscription({ planId: "startup", status })],
				}),
				readAtMs,
			}),
			entries,
		)
	const waiting: RootModel = { ...base, customer: { orgId: ORG, data: CustomerData.Loading() } }

	const lapsed = read(waiting, "expired", 5)
	expect(namesOf(lapsed.commands)).toContain("SaveRememberedBilling")
	expect(lapsed.model.shell.rememberedBilling[ORG]?.readAtMs).toBe(5)

	const active = read(lapsed.model, "active", 6)
	expect(namesOf(active.commands)).toContain("SaveRememberedBilling")
	expect(active.model.shell.rememberedBilling).toEqual({})

	// a paying org also drops what another tab may have saved
	expect(namesOf(read(waiting, "active", 5).commands)).toContain("SaveRememberedBilling")
	// an answer that lands once the session is over is not kept, and signing out forgets the rest
	const over = read({ ...waiting, session: Session.SignedOut() }, "expired", 5)
	expect(over.model.shell.rememberedBilling).toEqual({})
	expect(namesOf(over.commands)).not.toContain("SaveRememberedBilling")
	// another org's late answer changes nothing
	const other: RootModel = { ...waiting, customer: { orgId: "org_other", data: CustomerData.Loading() } }
	expect(read(other, "expired", 5).model).toBe(other)
})
