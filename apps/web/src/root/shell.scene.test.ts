// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The shell as the native root runs it, ported from `shell/shell.scene.test.ts`: the root's own
// `update` folds every shell message and the native `ShellView` draws the result. Each step's work
// is recorded by name; its answer is sent back as the message it would bring.
import { Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import type { InfraSurfaceLiteral } from "@maple/domain/http"
import { OrgId } from "@maple/domain"
import * as Toast from "@maple/views/kit/toast.helpers"
import { Array as Arr, Effect, Option, Schema, Stream, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { initCustomer } from "../pages/onboarding/model/plan-gate"
import { fromString as urlFromString } from "@/route/url"
import { AppRoute, hrefOf, urlToAppRoute } from "../route"
import { MeasureSidebarOverflow, MountMobileSheet, PositionShellMenu } from "../shell/frame-mounts"
import type { PageRails } from "../outbox"
import { commandNameOf } from "./commands"
import { ClerkPhase, RootMessage, RootModel, Session } from "./model"
import { ShellMessage } from "./shell/message"
import { initPreload } from "./preload"
import { initShell, type ShellState } from "./shell/state"
import { ShellView } from "./shell-view"
import { update } from "./update"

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
	parked: [],
	signInVisit: 0,
	isPaletteOpen: false,
	isShortcutsOpen: false,
	isConnectOpen: false,
	isSupportChannelOpen: false,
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
	it("the trigger folds the rail to icons and saves the cookie; ⌘B snaps it", () =>
		expectShell(signedIn(HOME), (s) => {
			const seen = { count: 0 }
			s.expect(sidebar).toHaveAttribute("data-state", "expanded")
			s.click(toggle).expectMount(MeasureSidebarOverflow())
			expect(ranSince(s, seen)).toEqual(["SaveSidebarState"])
			s.expect(sidebar).toHaveAttribute("data-state", "collapsed")
			s.expect(sidebar).toHaveAttribute("data-collapsible", "icon")
			s.expect(sidebar).toHaveAttribute("data-instant", false)
			s.expect(HtmlLocator.role("button", { name: "Explore" })).toHaveAttribute("aria-haspopup", "menu")
			s.click(toggle).expectMount(MeasureSidebarOverflow())
			s.expect(sidebar).toHaveAttribute("data-state", "expanded")
			send(s, ShellMessage.PressedSidebarShortcut()).expectMount(MeasureSidebarOverflow())
			s.expect(sidebar).toHaveAttribute("data-state", "collapsed")
			s.expect(sidebar).toHaveAttribute("data-instant", "")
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

	it("the dark mode switch flips the theme without closing the menu", () =>
		expectShell(signedIn(HOME), (s) => {
			const seen = { count: 0 }
			const dark = HtmlLocator.role("switch", { name: "Toggle dark mode" })
			s.click(userButton)
			placed(s)
			s.expect(dark).toHaveAttribute("aria-checked", "true")
			s.click(dark)
			expect(ranSince(s, seen)).toEqual(["SaveTheme"])
			s.expect(dark).toHaveAttribute("aria-checked", "false")
			s.expect(menu).toExist()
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
})

describe("native shell: namespace search", () => {
	const many = ["api", "billing", "checkout", "edge", "mail", "search", "shop", "web"]
	const openWith = (s: Steps, namespaces: ReadonlyArray<string>) => {
		s.click(orgButton)
		placed(s)
		send(s, ShellMessage.SucceededLoadNamespaces({ orgId: ORG, namespaces }))
	}

	it("from eight namespaces a search row filters the list; no match says so", () =>
		expectShell(signedIn(HOME), (s) => {
			const search = HtmlLocator.role("textbox")
			openWith(s, many)
			s.expect(search).toHaveAttribute("placeholder", "Search namespaces…")
			s.type(search, "sh")
			s.expect(HtmlLocator.role("menuitem", { name: "shop" })).toExist()
			s.expect(HtmlLocator.role("menuitem", { name: "api" })).toBeAbsent()
			s.expect(HtmlLocator.role("menuitem", { name: "All namespaces" })).toBeAbsent()
			s.type(search, "zzz")
			s.expect(Locator.text("No namespaces match")).toExist()
		}))

	it("below eight namespaces there is no search row", () =>
		expectShell(signedIn(HOME), (s) => {
			openWith(s, many.slice(0, 7))
			s.expect(HtmlLocator.role("textbox")).toBeAbsent()
			s.expect(HtmlLocator.role("menuitem", { name: "All namespaces" })).toExist()
		}))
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
	it("on an alerts page, Alerts opens its sections with the open one current", async () => {
		await expectShell(signedIn(at("/alerts/rules")), (s) => {
			s.expect(link("Rules")).toHaveAttribute("aria-current", "page")
			s.expect(link("Rules")).toHaveAttribute("href", "/alerts/rules")
			s.expect(link("Inbox")).toHaveAttribute("aria-current", false)
			s.expect(link("Silences")).toHaveAttribute("href", "/alerts/silences")
			s.expect(link("On-call")).toHaveAttribute("href", "/alerts/on-call")
		})
		await expectShell(signedIn(at("/alerts")), (s) => {
			s.expect(link("Inbox")).toHaveAttribute("aria-current", "page")
			s.expect(link("Rules")).toHaveAttribute("aria-current", false)
		})
	})

	it("a detail page marks the section it belongs to", async () => {
		await expectShell(signedIn(at("/alerts/schedules/sch_1")), (s) =>
			s.expect(link("On-call")).toHaveAttribute("aria-current", "page"),
		)
		await expectShell(signedIn(at("/alerts/uptime/mon_1")), (s) =>
			s.expect(link("Uptime")).toHaveAttribute("aria-current", "page"),
		)
	})

	it("the Inbox counts unacknowledged incidents for this org; another org's count is dropped", () =>
		expectShell(signedIn(at("/alerts/rules")), (s) => {
			send(s, ShellMessage.UpdatedAlertsInboxCount({ orgId: "org_other", count: 4 }))
			s.expect(Locator.text("4")).toBeAbsent()
			send(s, ShellMessage.UpdatedAlertsInboxCount({ orgId: ORG, count: 3 }))
			s.expect(Locator.text("3")).toExist()
			send(s, ShellMessage.UpdatedAlertsInboxCount({ orgId: ORG, count: 0 }))
			s.expect(Locator.text("0")).toBeAbsent()
		}))

	it("elsewhere the sections stay hidden; the map row shows only on the map", async () => {
		await expectShell(signedIn(at("/logs")), (s) => {
			s.expect(link("Alerts")).toExist()
			s.expect(link("Silences")).toBeAbsent()
			s.expect(link("Map")).toBeAbsent()
		})
		await expectShell(signedIn(at("/service-map")), (s) => {
			s.expect(link("Map")).toHaveAttribute("aria-current", "page")
			s.expect(link("All services")).toExist()
		})
	})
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

	it("a first visit lists no optional source until the combined read answered", () =>
		expectShell(signedIn(at("/infra")), (s) => {
			s.expect(link("Hosts")).toBeAbsent()
			send(s, surfacesAnswer(ORG, ["hosts"], { cloudflare: true }))
			s.expect(link("Hosts")).toExist()
			s.expect(link("Cloudflare")).toExist()
			s.expect(link("Kubernetes")).toBeAbsent()
		}))

	it("the surfaces remembered from the last visit lay the section out before anything answers", () =>
		expectShell(
			signedIn(at("/infra"), { rememberedSurfaces: { [ORG]: ["cloudflare", "hosts"] } }),
			(s) => {
				s.expect(link("Hosts")).toExist()
				s.expect(link("Cloudflare")).toExist()
				s.expect(link("Kubernetes")).toBeAbsent()
			},
		))
})

// Ported from `shell/page-sheets.scene.test.ts`. Every page is native: it reports its rails and
// draws its own sheets, so the shell owns the top bar's triggers and which rail is held open.
const USERS = at("/users")
const withRails = (model: RootModel, rails: PageRails): RootModel => ({
	...model,
	page: {
		id: "UsersList",
		islandKey: `UsersList|users|${ORG}`,
		route: model.route,
		breadcrumbs: [],
		isBlocking: false,
		source: null,
		topbar: null,
		rails,
	},
})
const BOTH: PageRails = { filters: { label: null }, right: true }
const openFilters = HtmlLocator.role("button", { name: "Open filters" })
const openContext = HtmlLocator.role("button", { name: "Open context" })

describe("native shell: page rails below lg", () => {
	const collapsed = (rails = BOTH) =>
		withRails(signedIn(USERS, { isMobile: true, isFilterCollapsed: true }), rails)

	it("the top bar gets a trigger for each rail the page reported", () =>
		expectShell(collapsed(), (s) => {
			s.expect(openFilters).toExist()
			s.expect(openContext).toExist()
		}))

	it("a rail named by its label names its trigger after it", () =>
		expectShell(collapsed({ filters: { label: "Settings" }, right: false }), (s) => {
			s.expect(openFilters).toBeAbsent()
			s.expect(openContext).toBeAbsent()
			s.expect(HtmlLocator.role("button", { name: "Open settings" })).toExist()
		}))

	it("at lg and up the rails stay inline and no trigger is drawn", () =>
		expectShell(withRails(signedIn(USERS), BOTH), (s) => {
			s.expect(openFilters).toBeAbsent()
			s.expect(openContext).toBeAbsent()
		}))
})

describe("native shell: the open rail", () => {
	const collapsed = withRails(signedIn(USERS, { isFilterCollapsed: true }), BOTH)
	const shellAfter = (model: RootModel, message: ShellMessage) =>
		update(model, RootMessage.GotShellMessage({ message }), []).model

	it("reaches the page below lg, and the page's close request closes it", () => {
		const open = shellAfter(collapsed, ShellMessage.ClickedOpenFilters())
		expect(open.shell.openRail).toBe("filters")
		expect(shellAfter(collapsed, ShellMessage.ClickedOpenContext()).shell.openRail).toBe("right")
		const closed = update(
			open,
			RootMessage.PageReported({
				islandKey: `UsersList|users|${ORG}`,
				report: { _tag: "Request", out: { _tag: "RequestedRailSheetClose" } },
			}),
			[],
		).model
		expect(closed.shell.openRail).toBeNull()
		// Crossing `lg` swaps the sheet for the inline rail: it comes back closed.
		expect(
			shellAfter(open, ShellMessage.ChangedFilterViewport({ isCollapsed: false })).shell.openRail,
		).toBeNull()
	})

	it("a search change keeps the sheet open; another page closes it", () => {
		const open = shellAfter(collapsed, ShellMessage.ClickedOpenFilters())
		const searched = update(
			open,
			RootMessage.ChangedUrl({ href: "http://app.test/users?q=ada" }),
			[],
		).model
		expect(searched.shell.openRail).toBe("filters")
		const left = update(open, RootMessage.ChangedUrl({ href: "http://app.test/logs" }), []).model
		expect(left.shell.openRail).toBeNull()
	})
})
