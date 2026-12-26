import { Array as Arr, Order, Record as Rec } from "effect"
import { describe, expect, test, vi } from "vitest"

// Some page modules read `window` at import time (event listeners or matchMedia); stub it once.
vi.hoisted(() => Object.assign(globalThis, { window: new EventTarget() }))

import { AppRoute, type RouteTag } from "../route"
import { isLazyPageEntry } from "./pages"
import { nativeEntries } from "./registry"

/** Non-page routes handled by redirects, auth/onboarding screens, or the root not-found body. */
const NON_PAGE_ROUTES: ReadonlyArray<RouteTag> = [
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
	"Anomaly",
	"Releases",
	"Release",
	"ErrorIssues",
	"InfraKubernetes",
]

describe("native page registry", () => {
	test("owned route tags plus NON_PAGE_ROUTES cover every tag of the AppRoute union with no duplicates", () => {
		expect(nativeEntries.length).toBeGreaterThan(0)
		const nonPageSet = new Set<RouteTag>(NON_PAGE_ROUTES)
		expect(nonPageSet.size).toBe(NON_PAGE_ROUTES.length)

		const seenRoutes = new Set<RouteTag>()
		for (const entry of nativeEntries) {
			expect(isLazyPageEntry(entry)).toBe(true)
			expect(entry.routes.length).toBeGreaterThan(0)
			for (const routeTag of entry.routes) {
				expect(seenRoutes.has(routeTag), `duplicate route owner: ${routeTag}`).toBe(false)
				expect(nonPageSet.has(routeTag), `non-page route registered: ${routeTag}`).toBe(false)
				seenRoutes.add(routeTag)
			}
		}

		const allAppRouteTags = Arr.sort(Order.String)(Rec.keys(AppRoute.cases))
		const coveredTags = Arr.sort(Order.String)([...seenRoutes, ...NON_PAGE_ROUTES])
		expect(coveredTags).toEqual(allAppRouteTags)
	})

	test(
		"every lazy section resolves via dynamic import, populates peek(), and matches its pages' declared routes",
		{ timeout: 120_000 },
		async () => {
			const seenIds = new Set<string>()
			const loadedSections = await Promise.all(
				Arr.map(nativeEntries, async (entry) => {
					expect(isLazyPageEntry(entry)).toBe(true)
					if (!isLazyPageEntry(entry)) return { entry, loaded: [] as const }
					const loaded = await entry.load()
					expect(entry.peek()).toBe(loaded)
					return { entry, loaded }
				}),
			)

			for (const { entry, loaded } of loadedSections) {
				expect(loaded.length).toBeGreaterThan(0)
				const declared = Arr.sort(Order.String)(entry.routes)
				const actual = Arr.sort(Order.String)(Arr.flatMap(loaded, (page) => page.routes))
				expect(actual).toEqual(declared)
				for (const page of loaded) {
					expect(seenIds.has(page.id), `duplicate page id: ${page.id}`).toBe(false)
					seenIds.add(page.id)
				}
			}
			expect(seenIds.size).toBeGreaterThanOrEqual(115)
		},
	)
})
