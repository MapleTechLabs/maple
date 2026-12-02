// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Safesight build's root redirects: home and telemetry pages settle on /security, which stays.
import { OrgId } from "@maple/domain"
import * as Toast from "@maple/views/ui/toast.helpers"
import { Option } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"

vi.hoisted(() => Object.assign(globalThis, { window: new EventTarget() }))
import { initCustomer } from "../model/onboarding/plan-gate"
import { AppRoute, type RouteTag } from "../../route"
import { ClerkPhase, type RootModel, Session } from "./model"
import { initPreload } from "./preload"
import { initShell } from "./shell/state"

afterEach(() => {
	vi.unstubAllEnvs()
})

const ORG = OrgId.make("org_acme")

const signedInAt = (route: AppRoute): RootModel => ({
	route,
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
})

/** The session module as a self-hosted build of `brand` loads it. */
const sessionFor = async (brand: string) => {
	vi.stubEnv("VITE_BRAND", brand)
	vi.stubEnv("VITE_MAPLE_AUTH_MODE", "self_hosted")
	vi.resetModules()
	return import("./session")
}

const urlOf = (redirect: Option.Option<{ url: string }>) =>
	Option.getOrNull(Option.map(redirect, (to) => to.url))

describe("the Safesight build's redirects", () => {
	test("home and the telemetry pages go to the Security hub in one redirect, held back meanwhile; Maple keeps them", async () => {
		const safesight = await sessionFor("safesight")
		const { urlToAppRoute } = await import("../../route")
		const { fromString } = await import("../../route/url")
		for (const route of [AppRoute.Home({ search: {} }), AppRoute.Services({ search: {} })]) {
			const target = urlOf(safesight.redirectOf(signedInAt(route)))
			expect(target).toMatch(/^\/security/)
			const landed = Option.match(fromString(`http://app.invalid${target ?? "/"}`), {
				onNone: () => AppRoute.Home({ search: {} }),
				onSome: urlToAppRoute,
			})
			expect(urlOf(safesight.redirectOf(signedInAt(landed)))).toBeNull()
			expect(safesight.isRouteHeldBack(signedInAt(route))).toBe(true)
		}
		const maple = await sessionFor("")
		expect(urlOf(maple.redirectOf(signedInAt(AppRoute.Services({ search: {} }))))).toBeNull()
	})

	test("/security and the pages Safesight keeps settle without another redirect", async () => {
		const { redirectOf } = await sessionFor("safesight")
		const kept: ReadonlyArray<AppRoute> = [
			AppRoute.SecurityFindings({ search: {} }),
			AppRoute.SecurityRuntimes(),
			AppRoute.Settings({ search: {} }),
		]
		for (const route of kept) {
			const tag: RouteTag = route._tag
			expect([tag, urlOf(redirectOf(signedInAt(route)))]).toEqual([tag, null])
		}
	})
})
