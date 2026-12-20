import { describe, expect, it } from "vitest"
import { routeOf, parseWindow } from "./routes.ts"

const at = (path: string) => new URL(`https://internal.maple.dev${path}`)

describe("routeOf", () => {
	it("serves the inventory at / with the default window", () => {
		expect(routeOf("GET", at("/"))).toEqual({ _tag: "Inventory", window: 30 })
		expect(routeOf("HEAD", at("/"))).toEqual({ _tag: "Inventory", window: 30 })
	})

	it("reads ?window and falls back to 30 on anything else", () => {
		expect(routeOf("GET", at("/?window=7"))).toEqual({ _tag: "Inventory", window: 7 })
		expect(routeOf("GET", at("/?window=90"))).toEqual({ _tag: "Inventory", window: 90 })
		expect(routeOf("GET", at("/?window=14"))).toEqual({ _tag: "Inventory", window: 30 })
		expect(routeOf("GET", at("/?window=abc"))).toEqual({ _tag: "Inventory", window: 30 })
		expect(routeOf("GET", at("/?window=7.0"))).toEqual({ _tag: "Inventory", window: 30 })
	})

	it("routes a known feature and 404s an unknown one", () => {
		expect(routeOf("GET", at("/feature/traces?window=7"))).toEqual({
			_tag: "Feature",
			key: "traces",
			window: 7,
		})
		expect(routeOf("GET", at("/feature/traces/"))).toEqual({ _tag: "Feature", key: "traces", window: 30 })
		expect(routeOf("GET", at("/feature/nope"))).toEqual({ _tag: "NotFound" })
		expect(routeOf("GET", at("/feature/"))).toEqual({ _tag: "NotFound" })
		expect(routeOf("GET", at("/feature/traces/extra"))).toEqual({ _tag: "NotFound" })
		expect(routeOf("GET", at("/feature/__proto__"))).toEqual({ _tag: "NotFound" })
	})

	it("accepts POST /admin/collect only from the same origin", () => {
		expect(routeOf("POST", at("/admin/collect"), "same-origin")).toEqual({ _tag: "Collect" })
		// A missing header (old client, curl, a proxy that strips it) is refused too.
		expect(routeOf("POST", at("/admin/collect"))).toEqual({ _tag: "NotFound" })
		expect(routeOf("POST", at("/admin/collect"), null)).toEqual({ _tag: "NotFound" })
		expect(routeOf("POST", at("/admin/collect"), "cross-site")).toEqual({ _tag: "NotFound" })
		expect(routeOf("POST", at("/admin/collect"), "same-site")).toEqual({ _tag: "NotFound" })
		expect(routeOf("POST", at("/admin/collect"), "none")).toEqual({ _tag: "NotFound" })
		expect(routeOf("GET", at("/admin/collect"))).toEqual({ _tag: "NotFound" })
	})

	it("404s other paths and methods", () => {
		expect(routeOf("GET", at("/favicon.ico"))).toEqual({ _tag: "NotFound" })
		expect(routeOf("POST", at("/"))).toEqual({ _tag: "NotFound" })
		expect(routeOf("DELETE", at("/feature/traces"))).toEqual({ _tag: "NotFound" })
	})
})

describe("parseWindow", () => {
	it("trims and defaults", () => {
		expect(parseWindow(null)).toBe(30)
		expect(parseWindow(" 90 ")).toBe(90)
		expect(parseWindow("")).toBe(30)
	})
})

describe("SECURITY_HEADERS", () => {
	it("allows no script and no external source, and is never cached", async () => {
		const { SECURITY_HEADERS } = await import("./routes.ts")
		const csp = SECURITY_HEADERS["content-security-policy"]
		expect(csp).toContain("default-src 'none'")
		expect(csp).toContain("frame-ancestors 'none'")
		expect(csp).not.toMatch(/script-src|https?:/)
		expect(SECURITY_HEADERS["cache-control"]).toBe("private, no-store")
		expect(SECURITY_HEADERS["x-content-type-options"]).toBe("nosniff")
		expect(SECURITY_HEADERS["referrer-policy"]).toBe("no-referrer")
	})
})
