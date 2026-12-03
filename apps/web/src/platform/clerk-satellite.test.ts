import { BRANDS } from "@maple/domain/brand"
import { Option } from "effect"
import { describe, expect, it } from "vitest"
import {
	accountBrandFor,
	allowedRedirectOrigins,
	clerkDomainOptions,
	postSignInTarget,
	redirectsToSafesight,
	satelliteAuthUrl,
} from "./clerk-satellite"

// `pk_<env>_` + base64("<frontend api>$"), as Clerk issues them.
const liveKey = `pk_live_${btoa("clerk.maple.dev$")}`
const testKey = `pk_test_${btoa("fond-owl-12.clerk.accounts.dev$")}`

describe("redirectsToSafesight", () => {
	it("matches the Safesight app's origin exactly", () => {
		expect(
			redirectsToSafesight("https://app.safesight.dev/security?x=1", "https://app.safesight.dev"),
		).toBe(true)
		for (const target of [
			"https://app.safesight.dev.evil.com/",
			"https://evil.safesight.dev/",
			"http://app.safesight.dev/",
			"/security",
			"javascript:alert(1)",
		]) {
			expect(redirectsToSafesight(target, "https://app.safesight.dev"), target).toBe(false)
		}
		expect(redirectsToSafesight(null, "https://app.safesight.dev")).toBe(false)
		expect(redirectsToSafesight("https://app.safesight.dev/", "")).toBe(false)
	})
})

describe("accountBrandFor", () => {
	const back = `?redirect_url=${encodeURIComponent("https://app.safesight.dev/")}`
	const at = (pathname: string, search: string) => ({ pathname, search })

	it("dresses the Maple sign-in as Safesight only when it returns there", () => {
		expect(accountBrandFor(BRANDS.maple, at("/sign-in", back), "https://app.safesight.dev").id).toBe(
			"safesight",
		)
		expect(
			accountBrandFor(BRANDS.maple, at("/sign-up/verify", back), "https://app.safesight.dev").id,
		).toBe("safesight")
		expect(
			accountBrandFor(
				BRANDS.maple,
				at("/sign-in", "?redirect_url=%2Fservices"),
				"https://app.safesight.dev",
			).id,
		).toBe("maple")
		expect(accountBrandFor(BRANDS.maple, at("/sign-in", back), "").id).toBe("maple")
		expect(accountBrandFor(BRANDS.safesight, at("/", ""), "").id).toBe("safesight")
	})

	it("never re-brands a dashboard page, whatever its query says", () => {
		for (const pathname of ["/traces", "/", "/sign-inx", "/settings/sign-in"])
			expect(accountBrandFor(BRANDS.maple, at(pathname, back), "https://app.safesight.dev").id).toBe(
				"maple",
			)
	})
})

describe("clerkDomainOptions", () => {
	it("makes a satellite build sign in on the primary and come back", () => {
		const options = clerkDomainOptions({
			publishableKey: liveKey,
			currentOrigin: "https://app.safesight.dev",
			satelliteDomain: "safesight.dev",
			signInUrl: "https://app.maple.dev/sign-in",
			safesightAppUrl: "",
		})
		expect(options).toEqual({
			isSatellite: true,
			domain: "safesight.dev",
			afterSignOutUrl: "https://app.maple.dev/sign-in?redirect_url=https%3A%2F%2Fapp.safesight.dev",
		})
	})

	it("lets the primary send people back to Safesight without narrowing Clerk's own defaults", () => {
		const options = clerkDomainOptions({
			publishableKey: liveKey,
			currentOrigin: "https://app.maple.dev",
			satelliteDomain: "",
			signInUrl: "/sign-in",
			safesightAppUrl: "https://app.safesight.dev/",
		})
		expect(options).toEqual({
			allowedRedirectOrigins: [
				"https://app.maple.dev",
				"https://maple.dev",
				"https://*.maple.dev",
				"https://app.safesight.dev",
			],
		})
	})

	it("adds nothing for a build with no Safesight app", () => {
		expect(
			clerkDomainOptions({
				publishableKey: liveKey,
				currentOrigin: "https://app.eu.maple.dev",
				satelliteDomain: "",
				signInUrl: "/sign-in",
				safesightAppUrl: "",
			}),
		).toEqual({})
	})
})

describe("allowedRedirectOrigins", () => {
	it("keeps the development account portal on a test key", () => {
		expect(allowedRedirectOrigins(testKey, "https://app-pr-12.maple.dev", [])).toContain(
			"https://fond-owl-12.clerk.accounts.dev",
		)
	})
})

describe("postSignInTarget", () => {
	const safesight = "https://app.safesight.dev"

	it("keeps a same-origin path and a URL on the exact configured Safesight origin", () => {
		expect(postSignInTarget("/traces?x=1", safesight)).toBe("/traces?x=1")
		expect(postSignInTarget("https://app.safesight.dev/security?x=1", safesight)).toBe(
			"https://app.safesight.dev/security?x=1",
		)
	})

	it("refuses lookalikes, other schemes, ports and hosts, credentials, and any origin when none is configured", () => {
		for (const target of [
			"https://app.safesight.dev.evil.com/",
			"https://evil.safesight.dev/",
			"http://app.safesight.dev/",
			"https://app.safesight.dev:8443/",
			"https://user@app.safesight.dev/",
			"https://app.maple.dev/",
			"//app.safesight.dev/",
			"javascript:alert(1)",
		]) {
			expect(postSignInTarget(target, safesight), target).toBeNull()
		}
		expect(postSignInTarget("https://app.safesight.dev/", "")).toBeNull()
		expect(postSignInTarget(null, safesight)).toBeNull()
	})
})

describe("satelliteAuthUrl", () => {
	const satellite = {
		satelliteDomain: "safesight.dev",
		signInUrl: "https://app.maple.dev/sign-in",
		signUpUrl: "https://app.maple.dev/sign-up",
		currentOrigin: "https://app.safesight.dev",
	}

	it("sends a satellite's sign-in and sign-up to the primary, with the way back to the page asked for", () => {
		const signIn = new URL(
			Option.getOrThrow(satelliteAuthUrl("sign-in", satellite, "/security/findings")),
		)
		expect(signIn.origin + signIn.pathname).toBe("https://app.maple.dev/sign-in")
		expect(signIn.searchParams.get("redirect_url")).toBe("https://app.safesight.dev/security/findings")
		const signUp = new URL(Option.getOrThrow(satelliteAuthUrl("sign-up", satellite, "https://evil.com/")))
		expect(signUp.pathname).toBe("/sign-up")
		expect(signUp.searchParams.get("redirect_url")).toBe("https://app.safesight.dev/")
	})

	it("mounts the card locally on a build that is not a satellite", () => {
		expect(satelliteAuthUrl("sign-in", { ...satellite, satelliteDomain: "" }, "/")).toEqual(Option.none())
	})
})
