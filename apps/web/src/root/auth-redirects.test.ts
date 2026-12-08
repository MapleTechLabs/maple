// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Sign-in across apps: Maple's auth pages return to a configured product's app, and a satellite
// build hands its auth pages to the primary's.
import * as Toast from "@maple/views/kit/toast.helpers"
import { Effect, Option, Record as Rec } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"

vi.hoisted(() =>
	Object.assign(globalThis, {
		window: Object.assign(new EventTarget(), { location: { origin: "https://app.other.test" } }),
	}),
)

import { initCustomer } from "../pages/onboarding/model/plan-gate"
import { AppRoute } from "../route"
import { ClerkPhase, type RootModel, Session } from "./model"
import { initPreload } from "./preload"
import { initShell } from "./shell/state"

afterEach(() => {
	vi.unstubAllEnvs()
	vi.unstubAllGlobals()
})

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

const signedUp = Session.SignedIn({ maybeOrgId: Option.none() })
const ACME_APP = "https://app.acme.test/traces?__clerk_synced=false"

/** The root's session module, fresh under this test's build env. */
const sessionModule = async (env: Readonly<Record<string, string>>) => {
	vi.resetModules()
	vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
	for (const [key, value] of Rec.toEntries(env)) vi.stubEnv(key, value)
	return import("./session")
}

/** Boot's product read on a Maple sign-in page whose `redirect_url` leaves for Acme's app. */
const loadAcme = async () => {
	vi.stubGlobal("fetch", () =>
		Promise.resolve(
			Response.json({ products: [{ id: "acme", name: "Acme", appUrl: "https://app.acme.test" }] }),
		),
	)
	const { loadAuthProducts } = await import("../platform/auth-products")
	await Effect.runPromise(
		loadAuthProducts(`https://app.maple.test/sign-up?redirect_url=${encodeURIComponent(ACME_APP)}`),
	)
}

const urlOf = (redirect: Option.Option<{ readonly url: string }>) => Option.map(redirect, (to) => to.url)

// Each case imports the root's session module afresh under its own env.
describe("Maple's sign-up for another product's app", { timeout: 30_000 }, () => {
	test("a finished sign-up returns to the product's app to onboard there, not to Maple's quick start", async () => {
		const { redirectOf } = await sessionModule({})
		await loadAcme()
		expect(
			urlOf(redirectOf(modelAt(AppRoute.SignUp({ search: { redirect_url: ACME_APP } }), signedUp))),
		).toEqual(Option.some(ACME_APP))
		expect(
			urlOf(redirectOf(modelAt(AppRoute.SignIn({ search: { redirect_url: ACME_APP } }), signedUp))),
		).toEqual(Option.some(ACME_APP))
	})

	test("a look-alike origin is dropped: the sign-up onboards on Maple", async () => {
		const { redirectOf } = await sessionModule({})
		await loadAcme()
		const lookAlike = "https://app.acme.test.evil.test/"
		expect(
			urlOf(redirectOf(modelAt(AppRoute.SignUp({ search: { redirect_url: lookAlike } }), signedUp))),
		).toEqual(Option.some("/quick-start"))
	})
})

describe("a satellite build's auth pages", { timeout: 30_000 }, () => {
	const SATELLITE = {
		VITE_CLERK_SATELLITE_DOMAIN: "other.test",
		VITE_CLERK_SIGN_IN_URL: "https://app.maple.test/sign-in",
		VITE_CLERK_SIGN_UP_URL: "https://app.maple.test/sign-up",
	}

	test("hand a signed-out visitor to the primary's sign-in, returning to where they were headed", async () => {
		const { redirectOf } = await sessionModule(SATELLITE)
		const handoff = urlOf(
			redirectOf(
				modelAt(AppRoute.SignIn({ search: { redirect_url: "/traces" } }), Session.SignedOut()),
			),
		)
		expect(handoff).toEqual(
			Option.some(
				"https://app.maple.test/sign-in?redirect_url=https%3A%2F%2Fapp.other.test%2Ftraces%3F__clerk_synced%3Dfalse",
			),
		)
		expect(
			Option.map(
				urlOf(redirectOf(modelAt(AppRoute.SignUp({ search: {} }), Session.SignedOut()))),
				(url) => new URL(url).pathname,
			),
		).toEqual(Option.some("/sign-up"))
	})

	test("draw no sign-in screen of their own", async () => {
		const { onboardingKeyOf } = await sessionModule(SATELLITE)
		const inputs = {
			session: "SignedOut" as const,
			maybeOrgId: Option.none(),
			timeZone: "UTC",
			maybeOrganization: Option.none(),
			memberships: [],
			maybeUser: Option.none(),
			customer: initCustomer(),
			maybePendingTask: Option.none(),
		}
		expect(onboardingKeyOf(AppRoute.SignIn({ search: {} }), inputs)).toEqual(Option.none())
		expect(onboardingKeyOf(AppRoute.SignUp({ search: {} }), inputs)).toEqual(Option.none())
	})
})
