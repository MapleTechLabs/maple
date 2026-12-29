// The shell as the native root runs it, ported from `shell/shell.scene.test.ts`: the root's own
// `update` folds every shell message and the native `ShellView` draws the result. Each step's work
// is recorded by name; its answer is sent back as the message it would bring.
import { Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import type { InfraSurfaceLiteral } from "@maple/domain/http"
import { OrgId } from "@maple/domain"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { PortalToasts } from "@maple/views/kit/Toast"
import * as Toast from "@maple/views/kit/toast.helpers"
import { Array as Arr, Effect, Option, Schema, Stream, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { initCustomer } from "../pages/onboarding/model/plan-gate"
import { fromString as urlFromString } from "@/route/url"
import { AppRoute, hrefOf, urlToAppRoute } from "../route"
import { MeasureSidebarOverflow, MountMobileSheet, PositionShellMenu } from "../shell/frame-mounts"

import { commandNameOf } from "./commands"
import { ClerkPhase, PageChunkLoad, RootMessage, RootModel, Session } from "./model"
import { lazyPage, type PageEntry } from "./pages"
import { ShellMessage } from "./shell/message"
import { initPreload } from "./preload"
import { initShell, type ShellState } from "./shell/state"
import { ShellView } from "./shell-view"
import { update } from "./update"
import { rootView } from "./view"

const ORG = OrgId.make("org_parity")

const statuses = (connected: Partial<Record<string, boolean>> = {}) => ({
	cloudflare: false,
	railway: false,
	vercel: false,
	planetscale: false,
	gcp: false,
	supabase: false,
	aws: false,
	...connected,
})

/** The combined sidebar read's answer for an org. */
const surfacesAnswer = (
	orgId: string,
	surfaces: ReadonlyArray<InfraSurfaceLiteral>,
	connected: Partial<Record<string, boolean>> = {},
) =>
	ShellMessage.SucceededLoadInfraSurfaces({
		orgId,
		maybeSurfaces: Option.some(surfaces),
		integrations: statuses(connected),
		isComplete: true,
	})

/** The root signed in to the org on `route`, its shell entered with `shell` laid over it. */
const signedIn = (route: AppRoute, shell: Partial<ShellState> = {}): RootModel => ({
	route,
	session: Session.SignedIn({ maybeOrgId: Option.some(ORG) }),
	clerk: ClerkPhase.Unused(),
	clerkSnapshot: null,
	customer: initCustomer(),
	knownToRenderApp: {},
	sessionTimeRange: { orgId: ORG, value: {}, nowMs: 0, isLoaded: true },
	timeZone: "UTC",
	shell: {
		...initShell({ isMobile: false, theme: "dark", pinnedNamespaces: {}, dashboardFavorites: [] }),
		maybeOrgId: Option.some(ORG),
		hasRequestedSidebarData: true,
		...shell,
	},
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
})

const HOME = AppRoute.Home({ search: {} })

const Host = Html.component({
	name: "ShellHost",
	props: Schema.Struct({ initial: RootModel }),
	model: Schema.Struct({ root: RootModel, ran: Schema.Array(Schema.String) }),
	message: RootMessage,
}).make({
	init: ($) => ({ root: $.props.initial, ran: [] }),
	update: ($, message) => {
		const step = update($.model.root, message, [])
		return $.set({ root: step.model, ran: [...$.model.ran, ...Arr.map(step.commands, commandNameOf)] })
	},
	// Messages the test sends stand in for the root's streams and its work's answers.
	subscriptions: () => [Subscription.make("test", Stream.never)],
	view: (h, model) =>
		h.div.attrs({ "data-ran": Arr.join(model.ran, " ") }).children(
			...ShellView(h, {
				model: model.root,
				clerk: null,
				currentPath: Arr.headNonEmpty(Str.split(hrefOf(model.root.route), "?")),
				orgId: ORG,
				hasSmartAlerts: true,
				page: h.main.children("Page"),
				pageActions: null,
			}),
		),
})

type Steps = HtmlScene.Steps<typeof Host>

const expectShell = (initial: RootModel, steps: (s: Steps) => void) =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(Host, { initial })
				if (!initial.shell.isMobile) s.expectMount(MeasureSidebarOverflow())
				steps(s)
			}),
		),
	)

const send = (s: Steps, message: ShellMessage) =>
	s.subscription("test", RootMessage.GotShellMessage({ message }))

/** The work the root ran since the last call, by name. */
const ranSince = (s: Steps, from: { count: number }): ReadonlyArray<string> => {
	const all = Arr.filter(Str.split(s.get(RAN).attrs?.["data-ran"] ?? "", " "), Str.isNonEmpty)
	const ran = all.slice(from.count)
	from.count = all.length
	return ran
}

const RAN = Locator.attr("data-ran")
const sidebar = Locator.attr("data-slot", "sidebar")
const toggle = HtmlLocator.role("button", { name: "Toggle sidebar" })

describe("native shell: sidebar collapse", () => {
	it("the trigger folds the rail to icons and saves the cookie; ⌘B folds it too", () =>
		expectShell(signedIn(HOME), (s) => {
			const seen = { count: 0 }
			s.expect(sidebar).toHaveAttribute("data-state", "expanded")
			s.click(toggle).expectMount(MeasureSidebarOverflow())
			expect(ranSince(s, seen)).toEqual(["SaveSidebarState"])
			s.expect(sidebar).toHaveAttribute("data-state", "collapsed")
			s.expect(sidebar).toHaveAttribute("data-collapsible", "icon")
			s.expect(HtmlLocator.role("button", { name: "Explore" })).toHaveAttribute("aria-haspopup", "menu")
			s.click(toggle).expectMount(MeasureSidebarOverflow())
			s.expect(sidebar).toHaveAttribute("data-state", "expanded")
			send(s, ShellMessage.PressedSidebarShortcut()).expectMount(MeasureSidebarOverflow())
			s.expect(sidebar).toHaveAttribute("data-state", "collapsed")
		}))
})

const POSITION = {
	side: "top",
	align: "start",
	x: 8,
	y: 722,
	availableWidth: 1430,
	availableHeight: 851,
	anchorWidth: 203,
	anchorHeight: 32,
	transformOrigin: "0% calc(100% + 4px)",
	anchor: { x: 8, y: 860, width: 203, height: 32 },
} as const

const menu = HtmlLocator.role("menu")
const userButton = HtmlLocator.role("button", { name: /Root$/ })
const orgButton = HtmlLocator.role("button", { name: /Self-hosted/ })

/** A menu opened: its popup placed. */
const placed = (s: Steps) => s.mounted(PositionShellMenu, POSITION)

describe("native shell: below md", () => {
	it("the trigger opens the nav as a sheet, reading its data once; the backdrop closes it", () =>
		expectShell(signedIn(HOME, { isMobile: true, hasRequestedSidebarData: false }), (s) => {
			const seen = { count: 0 }
			const sheet = HtmlLocator.role("dialog", { name: "Sidebar" })
			s.expect(sidebar).toBeAbsent()
			s.click(toggle).expectMount(MountMobileSheet()).expectMount(MeasureSidebarOverflow())
			s.expect(sheet).toExist()
			const boot = ranSince(s, seen)
			expect(boot).toContain("LoadInfraSurfaces")
			expect(boot).toContain("LoadOnCall")
			send(s, surfacesAnswer(ORG, []))
			expect(ranSince(s, seen)).toEqual(["SaveInfraSurfaces"])
			s.click(Locator.attr("data-slot", "sheet-backdrop"))
			s.expect(sheet).toBeAbsent()
			s.click(toggle).expectMount(MountMobileSheet()).expectMount(MeasureSidebarOverflow())
			expect(ranSince(s, seen)).toEqual([])
		}))
})

describe("native shell: menus", () => {
	it("the user menu opens over its trigger and Escape hands focus back to it", () =>
		expectShell(signedIn(HOME), (s) => {
			const seen = { count: 0 }
			s.click(userButton)
			s.expect(userButton).toHaveAttribute("aria-expanded", "true")
			placed(s)
			s.expect(Locator.attr("data-slot", "dropdown-menu-content")).toHaveAttribute("data-side", "top")
			s.expect(HtmlLocator.role("menuitem", { name: "Log out" })).toExist()
			s.keydown(menu, "Escape").expectDefaultPrevented()
			expect(ranSince(s, seen)).toEqual(["FocusElement"])
			s.expect(menu).toBeAbsent()
		}))
})

describe("native shell: org switcher", () => {
	it("each opening re-reads the namespaces; picking one pins it for this org", () =>
		expectShell(signedIn(HOME), (s) => {
			const seen = { count: 0 }
			s.click(orgButton)
			expect(ranSince(s, seen)).toEqual(["LoadNamespaces"])
			placed(s)
			s.expect(Locator.text("Loading namespaces")).toExist()
			send(s, ShellMessage.SucceededLoadNamespaces({ orgId: ORG, namespaces: ["checkout", "shop"] }))
			s.expect(HtmlLocator.role("menuitem", { name: "All namespaces" })).toExist()
			s.click(HtmlLocator.role("menuitem", { name: "shop" }))
			expect(ranSince(s, seen)).toEqual(["SaveNamespace"])
			s.expect(menu).toBeAbsent()
			s.click(HtmlLocator.role("button", { name: /^Self-hosted\s*shop$/ }))
			expect(ranSince(s, seen)).toEqual(["LoadNamespaces"])
			placed(s)
			// The listed names stay up while the fresh window is read.
			s.expect(HtmlLocator.role("menuitem", { name: "shop" })).toExist()
			s.click(HtmlLocator.role("menuitem", { name: "All namespaces" }))
			s.expect(HtmlLocator.role("button", { name: "Self-hosted" })).toExist()
		}))

	it("Tab closes the menu and hands the focus back to its button", () =>
		expectShell(signedIn(HOME), (s) => {
			const seen = { count: 0 }
			s.click(orgButton)
			placed(s)
			ranSince(s, seen)
			s.keydown(menu, "Tab").expectDefaultPrevented()
			expect(ranSince(s, seen)).toEqual(["FocusElement"])
			s.expect(menu).toBeAbsent()
		}))
})

describe("native shell: namespace search", () => {
	const many = ["api", "billing", "checkout", "edge", "mail", "search", "shop", "web"]
	const openWith = (s: Steps, namespaces: ReadonlyArray<string>) => {
		s.click(orgButton)
		placed(s)
		send(s, ShellMessage.SucceededLoadNamespaces({ orgId: ORG, namespaces }))
	}

	it("from eight namespaces a search row filters the list; no match says so", async () => {
		await expectShell(signedIn(HOME), (s) => {
			const search = HtmlLocator.role("textbox")
			openWith(s, many)
			s.expect(search).toHaveAttribute("placeholder", "Search namespaces…")
			s.type(search, "sh")
			s.expect(HtmlLocator.role("menuitem", { name: "shop" })).toExist()
			s.expect(HtmlLocator.role("menuitem", { name: "api" })).toBeAbsent()
			s.expect(HtmlLocator.role("menuitem", { name: "All namespaces" })).toBeAbsent()
			s.type(search, "zzz")
			s.expect(Locator.text("No namespaces match")).toExist()
		})

		// below eight namespaces there is no search row
		await expectShell(signedIn(HOME), (s) => {
			openWith(s, many.slice(0, 7))
			s.expect(HtmlLocator.role("textbox")).toBeAbsent()
			s.expect(HtmlLocator.role("menuitem", { name: "All namespaces" })).toExist()
		})
	})
})

describe("native shell: app update banner", () => {
	it("a newer deployed build shows the reload banner; Reload reloads the tab", () =>
		expectShell(signedIn(HOME), (s) => {
			const seen = { count: 0 }
			const banner = HtmlLocator.role("status")
			s.expect(banner).toBeAbsent()
			send(s, ShellMessage.CheckVersion())
			expect(ranSince(s, seen)).toEqual(["CheckDeployedCommit"])
			send(s, ShellMessage.CheckedDeployedCommit({ maybeCommit: Option.none() }))
			s.expect(banner).toBeAbsent()
			send(s, ShellMessage.CheckedDeployedCommit({ maybeCommit: Option.some("f00dfeed") }))
			s.expect(banner).toHaveText(/Maple was updated/)
			s.click(HtmlLocator.role("button", { name: "Reload" }))
			expect(ranSince(s, seen)).toEqual(["ReloadPage"])
		}))
})

const link = (name: string) => HtmlLocator.role("link", { name })
const at = (path: string) =>
	Option.getOrThrow(Option.map(urlFromString(`http://app.test${path}`), urlToAppRoute))

describe("native shell: alerts and services sections", () => {
	it("the Inbox counts unacknowledged incidents for this org; another org's count is dropped", () =>
		expectShell(signedIn(at("/alerts/rules")), (s) => {
			send(s, ShellMessage.UpdatedAlertsInboxCount({ orgId: "org_other", count: 4 }))
			s.expect(Locator.text("4")).toBeAbsent()
			send(s, ShellMessage.UpdatedAlertsInboxCount({ orgId: ORG, count: 3 }))
			s.expect(Locator.text("3")).toExist()
			send(s, ShellMessage.UpdatedAlertsInboxCount({ orgId: ORG, count: 0 }))
			s.expect(Locator.text("0")).toBeAbsent()
		}))

	it("an SLO page is the current page of the SLOs row alone, not of Alerts too", () =>
		expectShell(signedIn(at("/alerts/slos")), (s) => {
			s.expect(link("SLOs")).toHaveAttribute("aria-current", "page")
			s.expect(link("Alerts")).toHaveAttribute("aria-current", false)
			s.expect(link("Inbox")).toBeAbsent()
		}))

	it("On-call is listed once the read finds a schedule, and not for an org without one", () =>
		expectShell(signedIn(at("/alerts/rules"), { onCall: { _tag: "Loading" } }), (s) => {
			const answer = (scheduleNames: ReadonlyArray<string>) =>
				ShellMessage.SucceededLoadOnCall({
					orgId: ORG,
					readAtMs: 1_000,
					isFromCache: false,
					snapshot: {
						userId: "user_1",
						viewerTimeZone: "UTC",
						// A gap: nobody holds the shift, the schedule still counts.
						shifts: Arr.map(scheduleNames, (scheduleName) => ({
							scheduleName,
							userId: null,
							endsAtMs: null,
						})),
					},
				})
			send(s, answer([]))
			s.expect(link("On-call")).toBeAbsent()
			send(s, answer(["Checkout primary"]))
			s.expect(link("On-call")).toHaveAttribute("href", "/alerts/on-call")
		}))

	it("On-call hides until the first read answers, and stays through a failed read's retry", () =>
		expectShell(signedIn(at("/alerts/rules"), { onCall: { _tag: "Loading" } }), (s) => {
			s.expect(link("On-call")).toBeAbsent()
			send(s, ShellMessage.FailedLoadOnCall({ orgId: ORG, failedAtMs: 1_000 }))
			s.expect(link("On-call")).toExist()
			send(s, ShellMessage.ElapsedOnCallTimer({ nowMs: 61_000 }))
			s.expect(link("On-call")).toExist()
		}))
})

describe("native shell: infrastructure section", () => {
	it("only the sources the org reports or connected are listed", () =>
		expectShell(
			signedIn(at("/infra"), {
				infraPresence: { _tag: "Success", data: ["hosts"] },
				integrations: statuses({ cloudflare: true, vercel: true }),
			}),
			(s) => {
				s.expect(link("Hosts")).toExist()
				s.expect(link("Cloudflare")).toExist()
				s.expect(link("Vercel")).toHaveAttribute("href", "/infra/vercel")
				s.expect(link("Kubernetes")).toBeAbsent()
				s.expect(link("Railway")).toBeAbsent()
			},
		))
})

describe("native root: lazy page chunk failure view", () => {
	const makeFailedHost = (entries: ReadonlyArray<PageEntry>) =>
		Html.component({
			name: "ChunkFailureHost",
			props: Schema.Struct({ initial: RootModel }),
			model: Schema.Struct({ root: RootModel, ran: Schema.Array(Schema.String) }),
			message: RootMessage,
		}).make({
			init: ($) => ({ root: $.props.initial, ran: [] }),
			update: ($, message) => {
				const step = update($.model.root, message, entries)
				return $.set({
					root: step.model,
					ran: [...$.model.ran, ...Arr.map(step.commands, commandNameOf)],
				})
			},
			subscriptions: () => [Subscription.make("test", Stream.never)],
			view: (h, model) =>
				h.div
					.attrs({ "data-ran": Arr.join(model.ran, " ") })
					.children(...rootView(h, model.root, { entries, place: () => null })),
		})

	it("shows a recovery error state with Try again and Reload page when a route chunk fails", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const lazyHome = lazyPage(["Home"], () => Promise.reject(new Error("offline")))
					const FailedHost = makeFailedHost([lazyHome])
					const failure = toLoadFailure(new Error("Failed to fetch dynamically imported module"))
					const initial: RootModel = {
						...signedIn(HOME),
						pageChunkLoad: PageChunkLoad.Failed({ routeTag: "Home", failure }),
					}
					const s = yield* HtmlScene.make(FailedHost, { initial })
					s.expectMount(PortalToasts({ slot: "toast-portal" })).expectMount(
						MeasureSidebarOverflow(),
					)
					s.expect(HtmlLocator.role("alert")).toExist()
					s.expect(Locator.text("Maple was updated")).toExist()
					s.click(HtmlLocator.role("button", { name: "Reload page" }))
					expect(
						Arr.filter(Str.split(s.get(RAN).attrs?.["data-ran"] ?? "", " "), Str.isNonEmpty),
					).toContain("ReloadPage")
					s.click(HtmlLocator.role("button", { name: "Try again" }))
					expect(
						Arr.filter(Str.split(s.get(RAN).attrs?.["data-ran"] ?? "", " "), Str.isNonEmpty),
					).toContain("LoadPageChunk")
					s.expect(HtmlLocator.role("alert")).toBeAbsent()
				}),
			),
		))
})
