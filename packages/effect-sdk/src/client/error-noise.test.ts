import { expect, it } from "vitest"
import { isBrowserNoise } from "./error-noise.js"

const withStack = (message: string, stack: string): Error => {
	const error = new Error(message)
	error.stack = stack
	return error
}

it("isBrowserNoise", () => {
	// drops a rejection thrown from an extension's injected script
	const metaMask = withStack(
		"Failed to connect to MetaMask",
		"i: Failed to connect to MetaMask\n    at Object.connect (chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn/scripts/inpage.js:12:4822)",
	)
	expect.soft(isBrowserNoise(metaMask, "unhandledrejection")).toBe(true)
	expect
		.soft(
			isBrowserNoise(withStack("x", "connect@moz-extension://abc/inpage.js:1:2"), "unhandledrejection"),
		)
		.toBe(true)

	// drops an uncaught error whose script is an extension's
	expect
		.soft(
			isBrowserNoise(
				new Error("boom"),
				"window.onerror",
				"chrome-extension://fmkadmapgofadopljbjfkapdkoienihi/build/backendManager.js",
			),
		)
		.toBe(true)
})
