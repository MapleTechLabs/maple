import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { selectedDevApps } from "./dev-urls.ts"

describe("selectedDevApps", () => {
	const saved = process.env.MAPLE_DEV_APPS

	beforeEach(() => {
		delete process.env.MAPLE_DEV_APPS
	})

	afterEach(() => {
		if (saved === undefined) delete process.env.MAPLE_DEV_APPS
		else process.env.MAPLE_DEV_APPS = saved
	})

	it("includes security-audit automatically when api or ai is in a dev subset", () => {
		process.env.MAPLE_DEV_APPS = "api,web"
		expect([...selectedDevApps()]).toEqual(["api", "web", "security-audit"])
		process.env.MAPLE_DEV_APPS = "ai,web"
		expect([...selectedDevApps()]).toEqual(["ai", "web", "security-audit"])
	})
})
