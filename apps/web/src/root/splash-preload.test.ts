// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// A first visit holds the route behind the plan check's splash until the customer read returns; the
// route's page preload runs meanwhile, so the page mounts onto cached reads.
import { OrgId } from "@maple/domain"
import * as Toast from "@maple/views/kit/toast.helpers"
import { Array as Arr, Option } from "effect"
import { describe, expect, test, vi } from "vitest"

// The app in Clerk mode, before `auth-mode` reads it at import.
vi.hoisted(() => {
	vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
	Object.assign(globalThis, { window: new EventTarget() })
})
import type { ClerkSnapshot } from "../platform/clerk"
import { AppRoute } from "../route"
import { initCustomer } from "../pages/onboarding/model/plan-gate"
import { listPage as servicesListPage } from "../pages/services"
import { commandNameOf } from "./commands"
import { ClerkPhase, RootMessage, type RootModel, Session } from "./model"
import { initPreload } from "./preload"
import { initShell } from "./shell/state"
import { update } from "./update"

const ORG = OrgId.make("org_acme")
const entries = [servicesListPage.native]

const snapshot: ClerkSnapshot = {
	maybeUserId: Option.none(),
	maybeOrgId: Option.some(ORG),
	maybeUser: Option.none(),
	maybeOrganization: Option.some({
		id: ORG,
		name: "Acme",
		imageUrl: "",
		homeRegion: "us",
		isServedHere: true,
		isRegionOpen: false,
		flags: {
			aiAutoTriage: false,
			alertFlows: false,
			dataSources: false,
			deployments: false,
			llmEvals: false,
			securityAudit: false,
			securityPosture: false,
			smartAlertsShadow: false,
		},
	}),
	memberships: [],
	maybeRole: Option.none(),
	maybeGrants: Option.none(),
	maybePendingTask: Option.none(),
}

const signedIn = (knownToRenderApp: boolean): RootModel => ({
	route: AppRoute.Home({ search: {} }),
	session: Session.SignedIn({ maybeOrgId: Option.some(ORG) }),
	clerk: ClerkPhase.Loaded(),
	clerkSnapshot: snapshot,
	customer: initCustomer(),
	knownToRenderApp: knownToRenderApp ? { [ORG]: true } : {},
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
})

const opened = (knownToRenderApp: boolean) =>
	update(signedIn(knownToRenderApp), RootMessage.ChangedUrl({ href: "http://app.test/services" }), entries)

describe("native root: the plan check's splash", () => {
	test("a first visit reads the customer and preloads the held route's page", () => {
		const step = opened(false)
		const names = Arr.map(step.commands, commandNameOf)
		expect(step.model.page).toBeNull()
		expect(names).toContain("LoadCustomer")
		expect(names).toContain("PreloadHeldPage")
	})

	test("an org known to render the app mounts the page at once, with no held preload", () => {
		const step = opened(true)
		const names = Arr.map(step.commands, commandNameOf)
		expect(step.model.page?.id).toBe("ServicesList")
		expect(names).toContain("LoadCustomer")
		expect(names).not.toContain("PreloadHeldPage")
	})
})
