// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Runs in the `app-swap` project, where `@/app` is `acme-app.ts`, as another app's build swaps it:
// the root, shell and palette follow that app.
import { OrgId } from "@maple/domain"
import * as Toast from "@maple/views/ui/toast.helpers"
import { Array as Arr, Option } from "effect"
import { describe, expect, test, vi } from "vitest"

vi.hoisted(() => Object.assign(globalThis, { window: new EventTarget() }))

import { documentTitleOf } from "../native/model/chrome"
import { initCustomer } from "../native/model/onboarding/plan-gate"
import { hasProfilingRollout } from "../data/trace-source"
import { organizationFlagsOf } from "../platform/clerk"
import { AppRoute, hrefOf } from "../route"
import { ClerkPhase, type RootModel, Session } from "../native/root/model"
import { initPreload } from "../native/root/preload"
import { isRouteHeldBack, redirectOf } from "../native/root/session"
import { paletteEntries } from "../native/root/shell/palette-entries"
import { initShell, shellNavGroups } from "../native/root/shell/state"

const ORG = OrgId.make("org_acme")
const FINDINGS = hrefOf(AppRoute.SecurityFindings({ search: {} }))

const modelAt = (route: AppRoute, session: RootModel["session"]): RootModel => ({
	route,
	session,
	clerk: ClerkPhase.Unused(),
	clerkSnapshot: null,
	customer: initCustomer(),
	knownToRenderApp: {},
	sessionTimeRange: null,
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
})

const signedIn = Session.SignedIn({ maybeOrgId: Option.some(ORG) })

describe("a dashboard app other than Maple", () => {
	test("names every tab after itself", () => {
		expect(documentTitleOf([{ label: "Security" }, { label: "Findings" }])).toBe(
			"Findings · Security · Acme",
		)
	})

	test("draws its own sidebar, and its palette lists those pages, not Maple's", () => {
		expect(Arr.map(shellNavGroups(null), (group) => group.id)).toEqual(["acme"])
		const titles = Arr.map(
			Arr.filter(
				paletteEntries({ serviceNames: [], dashboards: [], favorites: [], theme: "light" }),
				(entry) => entry.group === "Navigation",
			),
			(entry) => entry.title,
		)
		expect(titles).toContain("Findings")
		expect(titles).not.toContain("Traces")
	})

	test("sends a signed-in visitor on from a route it does not serve, and leaves the others", () => {
		expect(
			Option.map(redirectOf(modelAt(AppRoute.Home({ search: {} }), signedIn)), (to) => to.url),
		).toEqual(Option.some(FINDINGS))
		expect(redirectOf(modelAt(AppRoute.SecurityFindings({ search: {} }), signedIn))).toEqual(
			Option.none(),
		)
	})

	test("mounts no page on a route it is sending elsewhere", () => {
		expect(isRouteHeldBack(modelAt(AppRoute.Home({ search: {} }), signedIn))).toBe(true)
		expect(isRouteHeldBack(modelAt(AppRoute.SecurityFindings({ search: {} }), signedIn))).toBe(false)
	})

	test("never sends the onboarding pages elsewhere, so it cannot fight the plan gate", () => {
		expect(redirectOf(modelAt(AppRoute.QuickStart({ search: {} }), signedIn))).toEqual(Option.none())
	})

	test("turns its features on for every org, whatever the org's own flags say", () => {
		expect(organizationFlagsOf({}).securityPosture).toBe(true)
		expect(organizationFlagsOf({}).llmEvals).toBe(false)
		// Span profiles read the flag on their own, outside the root.
		expect(hasProfilingRollout(true, {})).toBe(true)
	})
})
