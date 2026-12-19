import { afterEach, describe, expect, it } from "vitest"
import { debugIdsOf, resetDebugIdsForTests } from "./debug-ids"

const owner: Record<string, unknown> = globalThis

const APP = "https://cdn.test/assets/app-1a2b.js"
const VENDOR = "https://cdn.test/assets/vendor-9f8e.js?v=3"
const APP_ID = "11111111-1111-4111-8111-111111111111"
const VENDOR_ID = "22222222-2222-4222-8222-222222222222"

const v8Key = (url: string) => `Error\n    at ${url}:1:345\n    at https://cdn.test/assets/loader.js:9:9`

afterEach(() => {
	delete owner._mapleDebugIds
	delete owner._sentryDebugIds
	resetDebugIdsForTests()
})

describe("debugIdsOf", () => {
	it("reads Sentry's registry too, Maple's winning for the same script", () => {
		owner._sentryDebugIds = { [v8Key(APP)]: "sentry-app", [v8Key(VENDOR)]: VENDOR_ID }
		owner._mapleDebugIds = { [`${v8Key(APP)}\n    at extra.js:1:1`]: APP_ID }

		expect(debugIdsOf(`Error\n    at f (${APP}:1:1)\n    at ${VENDOR}:2:2`)).toBe(
			JSON.stringify({
				[APP]: APP_ID,
				[VENDOR]: VENDOR_ID,
			}),
		)
	})

	it("ignores malformed registries and entries", () => {
		owner._sentryDebugIds = "not a registry"
		owner._mapleDebugIds = { [v8Key(APP)]: 42, "no frames here": VENDOR_ID }

		expect(debugIdsOf(`Error\n    at f (${APP}:1:1)`)).toBeUndefined()
	})
})
