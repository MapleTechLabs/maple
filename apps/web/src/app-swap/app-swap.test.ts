// Runs in the `app-swap` project, where `@/app` is `acme-app.ts`, as another app's build swaps it:
// the root, shell and palette follow that app.
import { OrgId } from "@maple/domain"
import * as Toast from "@maple/views/kit/toast.helpers"
import { Array as Arr, Option } from "effect"
import { expect, test, vi } from "vitest"

vi.hoisted(() => Object.assign(globalThis, { window: new EventTarget() }))

import { documentTitleOf } from "../shell/chrome"
import { initCustomer } from "../pages/onboarding/model/plan-gate"
import { organizationFlagsOf } from "../platform/clerk"
import { AppRoute, hrefOf } from "../route"
import { ClerkPhase, PageChunkLoad, type RootModel, Session } from "../root/model"
import { initPreload } from "../root/preload"
import { redirectOf } from "../root/session"
import { paletteEntries } from "../root/shell/palette-entries"
import { initShell, shellNavGroups } from "../root/shell/state"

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

const signedIn = Session.SignedIn({ maybeOrgId: Option.some(ORG) })

test("a dashboard app other than Maple", () => {
	// names every tab after itself
	expect
		.soft(documentTitleOf([{ label: "Security" }, { label: "Findings" }]))
		.toBe("Findings · Security · Acme")

	// draws its own sidebar, and its palette lists those pages, not Maple's
	expect.soft(Arr.map(shellNavGroups(null), (group) => group.id)).toEqual(["acme"])
	const titles = Arr.map(
		Arr.filter(
			paletteEntries({ serviceNames: [], dashboards: [], favorites: [], theme: "light" }),
			(entry) => entry.group === "Navigation",
		),
		(entry) => entry.title,
	)
	expect.soft(titles).toContain("Findings")
	expect.soft(titles).not.toContain("Traces")

	// sends a signed-in visitor on from a route it does not serve, and leaves the others
	expect
		.soft(Option.map(redirectOf(modelAt(AppRoute.Home({ search: {} }), signedIn)), (to) => to.url))
		.toEqual(Option.some(FINDINGS))
	expect
		.soft(redirectOf(modelAt(AppRoute.SecurityFindings({ search: {} }), signedIn)))
		.toEqual(Option.none())

	// turns its features on for every org, whatever the org's own flags say
	expect.soft(organizationFlagsOf({}).securityPosture).toBe(true)
	expect.soft(organizationFlagsOf({}).llmEvals).toBe(false)
})
