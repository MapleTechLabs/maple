// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The sign-in round trip between the Maple app (the primary) and the Safesight app (its satellite).
import { OrgId } from "@maple/domain"
import * as Toast from "@maple/views/ui/toast.helpers"
import { Option } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"

vi.hoisted(() => Object.assign(globalThis, { window: new EventTarget() }))
import { initCustomer } from "../model/onboarding/plan-gate"
import { AppRoute } from "../../route"
import { ClerkPhase, type RootModel, Session } from "./model"
import { initPreload } from "./preload"
import { initShell } from "./shell/state"

afterEach(() => {
	vi.unstubAllEnvs()
	vi.unstubAllGlobals()
})

const ORG = OrgId.make("org_acme")
const SAFESIGHT = "https://app.safesight.test"
const PRIMARY_SIGN_IN = "https://app.maple.test/sign-in"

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
const signInAt = (redirectUrl: string) => AppRoute.SignIn({ search: { redirect_url: redirectUrl } })
const urlOf = (redirect: Option.Option<{ url: string }>) =>
	Option.getOrNull(Option.map(redirect, (to) => to.url))

/** The Maple app, which knows the Safesight app sign-in may return to. */
const primary = async () => {
	vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
	vi.stubEnv("VITE_SAFESIGHT_APP_URL", SAFESIGHT)
	vi.resetModules()
	return import("./session")
}

/** The Safesight app on prd: a satellite that signs in on the primary. */
const satellite = async () => {
	vi.stubEnv("VITE_BRAND", "safesight")
	vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
	vi.stubEnv("VITE_CLERK_SATELLITE_DOMAIN", "safesight.test")
	vi.stubEnv("VITE_CLERK_SIGN_IN_URL", PRIMARY_SIGN_IN)
	vi.stubGlobal("location", { origin: SAFESIGHT, search: "" })
	vi.resetModules()
	return import("./session")
}

describe("signing in for the Safesight app", () => {
	test("the Maple app sends a signed-in user back to the exact Safesight origin", async () => {
		const { redirectOf } = await primary()
		const back = `${SAFESIGHT}/security/findings`
		expect(urlOf(redirectOf(modelAt(signInAt(back), signedIn)))).toBe(back)
	})

	test("any other origin, or one that only looks like it, falls back to home", async () => {
		const { redirectOf } = await primary()
		for (const target of [
			"https://evil.test/",
			"https://app.safesight.test.evil.test/",
			`https://user:pw@app.safesight.test/`,
		]) {
			expect(urlOf(redirectOf(modelAt(signInAt(target), signedIn)))).toBe("/")
		}
	})

	test("the satellite sends /sign-in to the primary with the way back, and draws no card", async () => {
		const { redirectOf, onboardingKeyOf, onboardingInputsOf } = await satellite()
		const model = modelAt(signInAt("/security/cloud"), Session.SignedOut())
		const target = urlOf(redirectOf(model))
		expect(target).not.toBeNull()
		const url = new URL(target ?? "")
		expect(`${url.origin}${url.pathname}`).toBe(PRIMARY_SIGN_IN)
		expect(url.searchParams.get("redirect_url")).toBe(`${SAFESIGHT}/security/cloud`)
		const inputs = Option.getOrThrow(onboardingInputsOf(model))
		expect(onboardingKeyOf(model.route, inputs)).toEqual(Option.none())
	})
})
