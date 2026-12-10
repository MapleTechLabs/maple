import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { afterEach, describe, expect, test, vi } from "vitest"

afterEach(() => {
	vi.unstubAllGlobals()
	vi.unstubAllEnvs()
})

/** A signed-out clerk-js already on `window`, so no script tag is injected. */
const stubClerk = (pathname: string, settles = true, search = "") => {
	const load = vi.fn((_options: Readonly<Record<string, unknown>>) =>
		settles ? Promise.resolve() : new Promise<void>(() => {}),
	)
	vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
	const origin = "https://app.maple.test"
	vi.stubGlobal("location", { pathname, origin, href: `${origin}${pathname}${search}` })
	vi.stubGlobal("window", { Clerk: { load, user: null, session: null, organization: null } })
	return load
}

/** A fresh page load: `boot.ts` starts the boot, then the app's `clerk.ts` loads. */
const loadModules = async () => {
	vi.resetModules()
	const { startClerkBoot } = await import("./clerk-boot")
	startClerkBoot()
	const clerk = await import("./clerk")
	// The boot's first step (the cookie purge) is async: let it reach `clerk.load`.
	await new Promise((resolve) => setTimeout(resolve, 0))
	return clerk
}

describe("clerk boot", () => {
	test("the boot starts Clerk loading before the app asks, and LoadClerk joins that load", async () => {
		const load = stubClerk("/")
		const { loadClerk } = await loadModules()
		expect(load).toHaveBeenCalledTimes(1)

		await Effect.runPromise(Effect.all([loadClerk, loadClerk]))
		expect(load).toHaveBeenCalledTimes(1)
	})

	test("a lab page does not start Clerk until something asks for it", async () => {
		vi.stubEnv("VITE_MAPLE_LAB", "on")
		const load = stubClerk("/lab/bench/logs")
		const { loadClerk } = await loadModules()
		expect(load).not.toHaveBeenCalled()

		await Effect.runPromise(loadClerk)
		expect(load).toHaveBeenCalledTimes(1)
	})

	test("a load that never settles fails LoadClerk 20s after the app asks, with its boot timing", async () => {
		stubClerk("/", false)
		const { loadClerk } = await loadModules()
		const { error, attributes } = await Effect.runPromise(
			Effect.gen(function* () {
				const span = yield* Effect.currentSpan
				const fiber = yield* Effect.forkChild(loadClerk)
				yield* TestClock.adjust("19 seconds")
				expect(fiber.pollUnsafe()).toBeUndefined()
				yield* TestClock.adjust("1 second")
				return { error: yield* Effect.flip(Fiber.join(fiber)), attributes: span.attributes }
			}).pipe(Effect.withSpan("LoadClerk"), Effect.provide(TestClock.layer())),
		)
		expect(error).toMatchObject({
			_tag: "@maple/web/ClerkLoadError",
			message: "Clerk did not load in time",
		})
		expect(attributes.get("maple.clerk.booted_early")).toBe(true)
		expect(attributes.get("maple.clerk.load_start_ms")).toEqual(expect.any(Number))
		expect(attributes.get("maple.clerk.load_end_ms")).toEqual(expect.any(Number))
	})
})

describe("clerk boot options", () => {
	test("Maple's own sign-in reads no products and keeps Clerk's default redirect origins", async () => {
		const fetch = vi.fn()
		vi.stubGlobal("fetch", fetch)
		const load = stubClerk("/sign-in", true, "?redirect_url=%2Ftraces")
		await loadModules()
		expect(fetch).not.toHaveBeenCalled()
		expect(load.mock.calls[0]?.[0]).not.toHaveProperty("allowedRedirectOrigins")
		expect(load.mock.calls[0]?.[0]).not.toHaveProperty("isSatellite")
	})

	test("a redirect to a product's app reads the products and allows that app's origin", async () => {
		const fetch = vi.fn(() =>
			Promise.resolve(
				Response.json({
					products: [{ id: "acme", name: "Acme", appUrl: "https://app.acme.test" }],
				}),
			),
		)
		vi.stubGlobal("fetch", fetch)
		const load = stubClerk("/sign-in", true, "?redirect_url=https%3A%2F%2Fapp.acme.test%2F")
		await loadModules()
		await vi.waitFor(() => expect(load).toHaveBeenCalled())
		expect(fetch).toHaveBeenCalledTimes(1)
		expect(load.mock.calls[0]?.[0]).toMatchObject({
			allowedRedirectOrigins: ["https://app.maple.test", "https://app.acme.test"],
		})
	})

	test("a satellite build loads as a satellite that signs in on the primary", async () => {
		vi.stubEnv("VITE_CLERK_SATELLITE_DOMAIN", "other.test")
		vi.stubEnv("VITE_CLERK_SIGN_IN_URL", "https://app.maple.test/sign-in")
		vi.stubEnv("VITE_CLERK_SIGN_UP_URL", "https://app.maple.test/sign-up")
		const load = stubClerk("/")
		await loadModules()
		expect(load.mock.calls[0]?.[0]).toMatchObject({
			isSatellite: true,
			signInUrl: "https://app.maple.test/sign-in",
			signUpUrl: "https://app.maple.test/sign-up",
			afterSignOutUrl: expect.stringMatching(/^https:\/\/app\.maple\.test\/sign-in\?redirect_url=/),
		})
	})
})
