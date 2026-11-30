import { describe, expect, it } from "vitest"
import { Array as Arr, String as Str } from "effect"
import { aiZoneRoutes, isAiRoutedPath } from "./ai-routes"

/** Cloudflare's route matching for the patterns used here: exact, or a prefix ending in `*`. */
const routeMatches = (pattern: string, host: string, path: string): boolean => {
	const url = `${host}${path}`
	return Str.endsWith("*")(pattern) ? Str.startsWith(Str.slice(0, -1)(pattern))(url) : pattern === url
}

const HOST = "api-pr-7.maple.dev"

describe("aiZoneRoutes", () => {
	it("sends maple-ai exactly the paths api would otherwise forward to it", () => {
		const routes = aiZoneRoutes(HOST)
		for (const path of [
			"/mcp",
			"/mcp/",
			"/mcp/anything",
			"/api/chat/sessions/org:tab/events",
			"/internal/chat/apply",
			"/internal/mcp/tools",
			"/mcp-something",
			"/mcpx",
			"/.well-known/oauth-protected-resource/mcp",
			"/api/chat",
			"/api/chatter",
			"/internal/mcp",
			"/api/security-audit/targets",
			"/v2/errors",
		]) {
			const routed = Arr.some(routes, (route) => routeMatches(route.pattern, HOST, path))
			expect(routed, path).toBe(isAiRoutedPath(path))
		}
	})

	it("leaves a query-bearing /mcp to api's forward rather than claiming /mcp-x with a wildcard", () => {
		const routes = aiZoneRoutes(HOST)
		const routed = (path: string) => Arr.some(routes, (route) => routeMatches(route.pattern, HOST, path))
		expect([routed("/mcp?client=desktop"), routed("/mcp-x"), isAiRoutedPath("/mcp")]).toEqual([
			false,
			false,
			true,
		])
	})

	it("claims paths on the api host only", () => {
		const routes = aiZoneRoutes(HOST)
		expect(Arr.some(routes, (route) => routeMatches(route.pattern, "app-pr-7.maple.dev", "/mcp"))).toBe(
			false,
		)
	})
})
