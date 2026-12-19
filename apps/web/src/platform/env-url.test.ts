import { expect, it } from "vitest"
import { envUrl } from "./env-url"

it("envUrl", () => {
	// treats an unset or blank variable as unconfigured
	expect.soft(envUrl(undefined)).toBeUndefined()
	expect.soft(envUrl("   ")).toBeUndefined()

	// trims and drops one trailing slash
	expect.soft(envUrl("  https://api.maple.dev/ ")).toBe("https://api.maple.dev")
	expect.soft(envUrl("https://api.maple.dev/v1")).toBe("https://api.maple.dev/v1")
})
