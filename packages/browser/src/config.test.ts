import { resetKeylessWarningsForTests } from "@maple/browser-session"
import { afterEach, describe, expect, it, vi } from "vitest"
import { resolveConfig } from "./config"

describe("resolveConfig", () => {
	afterEach(() => {
		resetKeylessWarningsForTests()
		vi.restoreAllMocks()
	})

	it("treats the ingest key as auth only: keyless behind a proxy is silent", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		const proxied = resolveConfig({ serviceName: "s", endpoint: "https://telemetry.example.com" })
		expect(proxied.ingestKey).toBeUndefined()
		expect(proxied.tracingEnabled).toBe(true)
		expect(proxied.replayEnabled).toBe(true)
		expect(warn).not.toHaveBeenCalled()

		// Keyless against the hosted ingest is the one setup that cannot work.
		resolveConfig({ serviceName: "s" })
		expect(warn).toHaveBeenCalledTimes(1)
	})

	it("drops credential headers from captureHeaders, lowercased", () => {
		const config = resolveConfig({
			ingestKey: "k",
			serviceName: "s",
			tracing: {
				captureHeaders: {
					request: ["Authorization", "X-Request-Id"],
					response: ["Set-Cookie", "X-Cache"],
				},
			},
		})
		expect(config.captureHeaders).toEqual({ request: ["x-request-id"], response: ["x-cache"] })
	})
})
