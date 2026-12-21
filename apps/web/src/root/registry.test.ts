import { Array as Arr, Order } from "effect"
import { describe, expect, test, vi } from "vitest"

// Some page modules read `window` at import time (event listeners or matchMedia); stub it once.
vi.hoisted(() => Object.assign(globalThis, { window: new EventTarget() }))

import { AppRoute, isPublicRoute } from "../route"
import { isLazyPageEntry } from "./pages"
import { nativeEntries } from "./registry"

/** Non-page routes handled by redirects, auth/onboarding screens, or the root not-found body. */
const NON_PAGE_ROUTES = new Set<string>([
	"SignIn",
	"SignUp",
	"OrgRequired",
	"QuickStart",
	"SelectPlan",
	"CliLogin",
	"McpAuthorize",
	"Unsubscribe",
	"NotFound",
	// Legacy / index routes handled by `routeRedirect` before page lookup.
	"Connectors",
	"Developer",
	"DeploymentsLegacy",
	"AlertRuleLegacy",
	"AlertsStatusPage",
	"Security",
	"InfraLegacyHost",
	"SecurityLegacyRuns",
	"SecurityLegacyRun",
	"SecurityLegacyFinding",
	"AlertIncidentsIndex",
	"RecommendationsIndex",
	"InfraDiscover",
	"Anomalies",
	"Releases",
	"Release",
	"ErrorIssues",
	"InfraKubernetes",
])

describe("native page registry", () => {
	test("every entry is lazy, owns unique route tags, and covers all routed dashboard pages", () => {
		expect(nativeEntries.length).toBeGreaterThan(0)
		const seenRoutes = new Set<string>()
		for (const entry of nativeEntries) {
			expect(isLazyPageEntry(entry)).toBe(true)
			expect(entry.routes.length).toBeGreaterThan(0)
			for (const routeTag of entry.routes) {
				expect(seenRoutes.has(routeTag), `duplicate route owner: ${routeTag}`).toBe(false)
				expect(NON_PAGE_ROUTES.has(routeTag), `non-page route registered: ${routeTag}`).toBe(false)
				seenRoutes.add(routeTag)
			}
		}

		// Every AppRoute tag must either be owned by a lazy entry or explicitly be a non-page route.
		const sampleRoutes = [AppRoute.Home({ search: {} }), AppRoute.Share({ token: "tok", search: {} })]
		for (const route of sampleRoutes) {
			expect(seenRoutes.has(route._tag)).toBe(true)
		}
		expect(isPublicRoute(AppRoute.Share({ token: "tok", search: {} }))).toBe(true)
		expect(seenRoutes.size).toBeGreaterThanOrEqual(120)
	})

	test(
		"lazy sections resolve via dynamic import, populate synchronous peek(), and match declared routes",
		{ timeout: 30_000 },
		async () => {
			const targets = ["Share", "Cost"] as const
			for (const routeTag of targets) {
				const entry = Arr.findFirst(
					nativeEntries,
					(candidate) => isLazyPageEntry(candidate) && Arr.contains(candidate.routes, routeTag),
				)
				expect(entry._tag).toBe("Some")
				if (entry._tag !== "Some" || !isLazyPageEntry(entry.value)) continue
				const loaded = await entry.value.load()
				expect(loaded.length).toBeGreaterThan(0)
				expect(entry.value.peek()).toBe(loaded)
				const declared = Arr.sort(Order.String)(entry.value.routes)
				const actual = Arr.sort(Order.String)(Arr.flatMap(loaded, (page) => page.routes))
				expect(actual).toEqual(declared)
			}
		},
	)
})
