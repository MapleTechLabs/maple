import { describe, expect, it } from "vitest"
import { isBrowserNoise } from "./error-noise.js"

const withStack = (message: string, stack: string): Error => {
	const error = new Error(message)
	error.stack = stack
	return error
}

describe("isBrowserNoise", () => {
	it("drops a rejection thrown from an extension's injected script", () => {
		const metaMask = withStack(
			"Failed to connect to MetaMask",
			"i: Failed to connect to MetaMask\n    at Object.connect (chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn/scripts/inpage.js:12:4822)",
		)
		expect(isBrowserNoise(metaMask, "unhandledrejection")).toBe(true)
		expect(
			isBrowserNoise(withStack("x", "connect@moz-extension://abc/inpage.js:1:2"), "unhandledrejection"),
		).toBe(true)
	})

	it("drops an uncaught error whose script is an extension's", () => {
		expect(
			isBrowserNoise(
				new Error("boom"),
				"window.onerror",
				"chrome-extension://fmkadmapgofadopljbjfkapdkoienihi/build/backendManager.js",
			),
		).toBe(true)
	})
})
