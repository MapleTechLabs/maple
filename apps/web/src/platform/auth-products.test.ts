import { Schema } from "effect"
import { ProductId } from "@maple/domain/product"
import { expect, test } from "vitest"
import { allowedRedirectOriginsOf, authTargetOf, hasForeignRedirect } from "./auth-products"

const ACME = {
	id: Schema.decodeSync(ProductId)("acme"),
	name: "Acme",
	appUrl: "https://app.acme.test",
}

test("products on Maple's sign-in", () => {
	// are read only when the redirect leaves this origin
	const signIn = "https://app.maple.test/sign-in"
	expect.soft(hasForeignRedirect(signIn)).toBe(false)
	expect.soft(hasForeignRedirect(`${signIn}?redirect_url=%2Ftraces`)).toBe(false)
	expect
		.soft(hasForeignRedirect(`${signIn}?redirect_url=https%3A%2F%2Fapp.maple.test%2Ftraces`))
		.toBe(false)
	expect.soft(hasForeignRedirect(`${signIn}?redirect_url=https%3A%2F%2Fapp.acme.test%2F`)).toBe(true)

	// Clerk may return to this origin and each product's app origin
	expect
		.soft(allowedRedirectOriginsOf("https://app.maple.test", [ACME]))
		.toEqual(["https://app.maple.test", "https://app.acme.test"])

	// a redirect lands on a same-origin path or exactly on a product's app, nowhere else
	expect.soft(authTargetOf([ACME], "/traces")).toBe("/traces")
	expect
		.soft(authTargetOf([ACME], "https://app.acme.test/traces?__clerk_synced=false"))
		.toBe("https://app.acme.test/traces?__clerk_synced=false")
	expect.soft(authTargetOf([ACME], "https://app.acme.test.evil.test/")).toBeNull()
	expect.soft(authTargetOf([ACME], "https://evil-app.acme.test/")).toBeNull()
	expect.soft(authTargetOf([ACME], "http://app.acme.test/")).toBeNull()
	expect.soft(authTargetOf([], "https://app.acme.test/")).toBeNull()
	expect.soft(authTargetOf([ACME], "//evil.test/")).toBeNull()
})
