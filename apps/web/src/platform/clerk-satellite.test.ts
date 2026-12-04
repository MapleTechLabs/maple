import { Option } from "effect"
import { describe, expect, test } from "vitest"
import {
	clerkScriptAttributes,
	satelliteHandoffUrl,
	satelliteLoadOptions,
	satelliteOf,
} from "./clerk-satellite"

const ENV = {
	VITE_CLERK_SATELLITE_DOMAIN: "other.test",
	VITE_CLERK_SIGN_IN_URL: "https://app.maple.test/sign-in",
	VITE_CLERK_SIGN_UP_URL: "https://app.maple.test/sign-up",
}

const satellite = Option.getOrThrow(satelliteOf(ENV))

describe("satellite build env", () => {
	test("a satellite needs its domain and the primary's absolute sign-in and sign-up pages", () => {
		expect(satellite).toEqual({
			domain: "other.test",
			signInUrl: "https://app.maple.test/sign-in",
			signUpUrl: "https://app.maple.test/sign-up",
		})
		expect(satelliteOf({})).toEqual(Option.none())
		expect(satelliteOf({ ...ENV, VITE_CLERK_SIGN_IN_URL: "/sign-in" })).toEqual(Option.none())
		expect(satelliteOf({ ...ENV, VITE_CLERK_SATELLITE_DOMAIN: "https://other.test" })).toEqual(
			Option.none(),
		)
	})

	test("Maple's own build is no satellite, and its relative pages stay valid", () => {
		expect(
			satelliteOf({ VITE_CLERK_SIGN_IN_URL: "/sign-in", VITE_CLERK_SIGN_UP_URL: "/sign-up" }),
		).toEqual(Option.none())
	})
})

describe("loading clerk-js as a satellite", () => {
	test("the script tag names the satellite domain, which clerk-js reads when it constructs", () => {
		expect(clerkScriptAttributes("pk_live_x", Option.some(satellite))).toEqual({
			"data-clerk-js-script": "true",
			"data-clerk-publishable-key": "pk_live_x",
			"data-clerk-domain": "other.test",
		})
		expect(clerkScriptAttributes("pk_live_x", Option.none())).not.toHaveProperty("data-clerk-domain")
	})

	test("loads as a satellite, signs in on the primary, and signs out to the primary's sign-in", () => {
		expect(satelliteLoadOptions(satellite, "https://app.other.test")).toEqual({
			isSatellite: true,
			signInUrl: "https://app.maple.test/sign-in",
			signUpUrl: "https://app.maple.test/sign-up",
			afterSignOutUrl:
				"https://app.maple.test/sign-in?redirect_url=https%3A%2F%2Fapp.other.test%2F%3F__clerk_synced%3Dfalse",
		})
	})
})

describe("satellite hand-off", () => {
	test("sends sign-in and sign-up to the primary with a way back that syncs the session", () => {
		const signIn = new URL(satelliteHandoffUrl(satellite, "SignIn", "https://app.other.test/traces?x=1"))
		expect(signIn.origin + signIn.pathname).toBe("https://app.maple.test/sign-in")
		expect(signIn.searchParams.get("redirect_url")).toBe(
			"https://app.other.test/traces?x=1&__clerk_synced=false",
		)
		const signUp = new URL(satelliteHandoffUrl(satellite, "SignUp", "https://app.other.test/"))
		expect(signUp.origin + signUp.pathname).toBe("https://app.maple.test/sign-up")
	})
})
