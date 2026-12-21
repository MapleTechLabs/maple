import { describe, expect, it } from "vitest"
import { ErrorNotificationEnvironmentRoute } from "@maple/domain/http"
import { AlertDestinationId } from "@maple/primitives"
import {
	deliveryKeyForErrorNotification,
	EMPTY_ERROR_NOTIFICATION_SCOPE,
	extractTriggeringScopes,
	filterRegressingEnvironments,
	formatErrorNotificationDedupeKey,
	formatErrorNotificationGroupKey,
	formatErrorNotificationTitle,
	matchesEnvironmentScope,
	matchesScopePattern,
	matchesServiceScope,
	mergeEnvironmentObservations,
	normalizeEnvironmentRoutes,
	normalizeScopePatterns,
	planOpenErrorNotifications,
	planResolveErrorNotifications,
	resolveNotificationDestinations,
} from "./error-notification-routing"

const DEST_QA = AlertDestinationId.make("00000000-0000-4000-8000-000000000001")
const DEST_SHARED = AlertDestinationId.make("00000000-0000-4000-8000-000000000002")
const DEST_FALLBACK = AlertDestinationId.make("00000000-0000-4000-8000-000000000003")

const ROUTES = [
	new ErrorNotificationEnvironmentRoute({ environments: ["qa"], destinationIds: [DEST_QA] }),
	new ErrorNotificationEnvironmentRoute({ environments: ["uat", "prod"], destinationIds: [DEST_SHARED] }),
]

describe("error-notification-routing", () => {
	it("routes by deployment environment case-insensitively and falls back for missing or unmatched", () => {
		{
			expect.soft(resolveNotificationDestinations("qa", [DEST_FALLBACK], ROUTES)).toEqual([DEST_QA])
			expect.soft(resolveNotificationDestinations("QA", [DEST_FALLBACK], ROUTES)).toEqual([DEST_QA])
			expect
				.soft(resolveNotificationDestinations("uat", [DEST_FALLBACK], ROUTES))
				.toEqual([DEST_SHARED])
			expect
				.soft(resolveNotificationDestinations("prod", [DEST_FALLBACK], ROUTES))
				.toEqual([DEST_SHARED])
			expect
				.soft(resolveNotificationDestinations("staging", [DEST_FALLBACK], ROUTES))
				.toEqual([DEST_FALLBACK])
			expect
				.soft(resolveNotificationDestinations(null, [DEST_FALLBACK], ROUTES))
				.toEqual([DEST_FALLBACK])
			expect
				.soft(resolveNotificationDestinations("   ", [DEST_FALLBACK], ROUTES))
				.toEqual([DEST_FALLBACK])
			// A matched route with no destinations selected falls back to default destinations.
			const emptyRoute = [
				new ErrorNotificationEnvironmentRoute({ environments: ["prod"], destinationIds: [] }),
			]
			expect
				.soft(resolveNotificationDestinations("prod", [DEST_FALLBACK], emptyRoute))
				.toEqual([DEST_FALLBACK])
		}

		// keeps exact default destinations when no environment routes are configured
		expect
			.soft(resolveNotificationDestinations("qa", [DEST_QA, DEST_SHARED], []))
			.toEqual([DEST_QA, DEST_SHARED])
		expect.soft(resolveNotificationDestinations(null, [DEST_QA], [])).toEqual([DEST_QA])

		{
			// plans one notification per distinct triggering environment with collision-free delivery keys
			const planned = planOpenErrorNotifications({
				orgId: "org_1",
				incidentId: "inc_1",
				totalCount: 5,
				observations: [
					{ deploymentEnv: "qa", count: 3, serviceVersions: ["v2"] },
					{ deploymentEnv: "prod", count: 2, serviceVersions: ["v2"] },
				],
				defaultDestinationIds: [DEST_FALLBACK],
				environmentRoutes: ROUTES,
			})

			expect.soft(planned).toEqual([
				{
					deploymentEnv: "prod",
					deliveryKey: "err:org_1:inc_1:open:env:prod",
					destinationIds: [DEST_SHARED],
					count: 2,
				},
				{
					deploymentEnv: "qa",
					deliveryKey: "err:org_1:inc_1:open:env:qa",
					destinationIds: [DEST_QA],
					count: 3,
				},
			])
		}
		{
			// gives distinct delivery keys when two environments in one tick map to the same destination
			const planned = planOpenErrorNotifications({
				orgId: "org_1",
				incidentId: "inc_1",
				totalCount: 7,
				observations: [
					{ deploymentEnv: "uat", count: 2, serviceVersions: [] },
					{ deploymentEnv: "prod", count: 5, serviceVersions: [] },
				],
				defaultDestinationIds: [DEST_FALLBACK],
				environmentRoutes: ROUTES,
			})

			expect.soft(planned).toEqual([
				{
					deploymentEnv: "prod",
					deliveryKey: "err:org_1:inc_1:open:env:prod",
					destinationIds: [DEST_SHARED],
					count: 5,
				},
				{
					deploymentEnv: "uat",
					deliveryKey: "err:org_1:inc_1:open:env:uat",
					destinationIds: [DEST_SHARED],
					count: 2,
				},
			])
		}
		{
			// uses the legacy delivery key and total count when environment is absent
			const planned = planOpenErrorNotifications({
				orgId: "org_1",
				incidentId: "inc_1",
				totalCount: 4,
				observations: [],
				defaultDestinationIds: [DEST_FALLBACK],
				environmentRoutes: ROUTES,
			})

			expect.soft(planned).toEqual([
				{
					deploymentEnv: null,
					deliveryKey: "err:org_1:inc_1:open",
					destinationIds: [DEST_FALLBACK],
					count: 4,
				},
			])
		}
	})

	it("filters regressing environments to those carrying a post-fix version", () => {
		const filtered = filterRegressingEnvironments(
			[
				{ deploymentEnv: "qa", count: 5, serviceVersions: ["v1"] },
				{ deploymentEnv: "prod", count: 2, serviceVersions: ["v2"] },
			],
			["v1"],
		)
		expect.soft(filtered).toEqual([{ deploymentEnv: "prod", count: 2, serviceVersions: ["v2"] }])

		// routes resolve notifications to the environments recorded when the incident opened
		const planned = planResolveErrorNotifications({
			orgId: "org_1",
			incidentId: "inc_1",
			totalCount: 12,
			deploymentEnvs: ["qa", "prod"],
			defaultDestinationIds: [DEST_FALLBACK],
			environmentRoutes: ROUTES,
		})

		expect.soft(planned).toEqual([
			{
				deploymentEnv: "qa",
				deliveryKey: "err:org_1:inc_1:resolve:env:qa",
				destinationIds: [DEST_QA],
				count: 12,
			},
			{
				deploymentEnv: "prod",
				deliveryKey: "err:org_1:inc_1:resolve:env:prod",
				destinationIds: [DEST_SHARED],
				count: 12,
			},
		])

		// formats notification titles, group keys, and dedupe keys with or without environment
		expect
			.soft(
				formatErrorNotificationTitle({
					exceptionType: "TypeError",
					serviceName: "checkout-api",
					deploymentEnv: "qa",
				}),
			)
			.toBe("[QA] TypeError in checkout-api")
		expect
			.soft(
				formatErrorNotificationTitle({
					exceptionType: "TypeError",
					serviceName: "checkout-api",
					deploymentEnv: "uat",
				}),
			)
			.toBe("[UAT] TypeError in checkout-api")
		expect
			.soft(
				formatErrorNotificationTitle({
					exceptionType: "TypeError",
					serviceName: "checkout-api",
					deploymentEnv: "prod",
				}),
			)
			.toBe("[PROD] TypeError in checkout-api")
		expect
			.soft(
				formatErrorNotificationTitle({
					exceptionType: "TypeError",
					serviceName: "checkout-api",
					deploymentEnv: null,
				}),
			)
			.toBe("TypeError in checkout-api")

		expect
			.soft(formatErrorNotificationGroupKey({ serviceName: "checkout-api", deploymentEnv: "prod" }))
			.toBe("checkout-api (prod)")
		expect
			.soft(formatErrorNotificationGroupKey({ serviceName: "checkout-api", deploymentEnv: "Prod" }))
			.toBe("checkout-api (prod)")
		expect
			.soft(formatErrorNotificationGroupKey({ serviceName: "checkout-api", deploymentEnv: null }))
			.toBe("checkout-api")

		expect
			.soft(
				formatErrorNotificationDedupeKey({ orgId: "org_1", issueId: "iss_1", deploymentEnv: "PROD" }),
			)
			.toBe("error:org_1:iss_1:prod")
		expect
			.soft(formatErrorNotificationDedupeKey({ orgId: "org_1", issueId: "iss_1", deploymentEnv: null }))
			.toBe("error:org_1:iss_1")
		expect
			.soft(deliveryKeyForErrorNotification("org_1", "inc_1", "open", "qa:1"))
			.toBe("err:org_1:inc_1:open:env:qa%3A1")

		// normalizes routes and merges duplicate-cased environment observations
		const normalized = normalizeEnvironmentRoutes([
			new ErrorNotificationEnvironmentRoute({
				environments: [" qa ", "QA", "uat"],
				destinationIds: [DEST_QA, DEST_QA],
			}),
		])
		expect.soft(normalized).toEqual([{ environments: ["qa", "uat"], destinationIds: [DEST_QA] }])

		const merged = mergeEnvironmentObservations(
			[{ deploymentEnv: "qa", count: 2, serviceVersions: ["v1"] }],
			[{ deploymentEnv: "QA", count: 3, serviceVersions: ["v2"] }],
		)
		expect.soft(merged).toEqual([{ deploymentEnv: "qa", count: 5, serviceVersions: ["v1", "v2"] }])
	})

	it("reports accumulated total count for promoted multi-env candidates", () => {
		const planned = planOpenErrorNotifications({
			orgId: "org_1",
			incidentId: "inc_1",
			totalCount: 10,
			observations: [
				{ deploymentEnv: "qa", count: 1, serviceVersions: [] },
				{ deploymentEnv: "prod", count: 1, serviceVersions: [] },
			],
			defaultDestinationIds: [DEST_FALLBACK],
			environmentRoutes: ROUTES,
		})
		expect(planned).toEqual([
			{
				deploymentEnv: "prod",
				deliveryKey: "err:org_1:inc_1:open:env:prod",
				destinationIds: [DEST_SHARED],
				count: 10,
			},
			{
				deploymentEnv: "qa",
				deliveryKey: "err:org_1:inc_1:open:env:qa",
				destinationIds: [DEST_QA],
				count: 10,
			},
		])
	})

	it("evaluates environment and service scope patterns including globs, allowlists, and denylists", () => {
		expect
			.soft(normalizeScopePatterns([" prod ", "PROD", "", "  ", "preview-*"]))
			.toEqual(["prod", "preview-*"])

		expect.soft(matchesScopePattern("prod", "PROD")).toBe(true)
		expect.soft(matchesScopePattern("preview-*", "preview-pr-42")).toBe(true)
		expect.soft(matchesScopePattern("preview-*", "preview-")).toBe(true)
		expect.soft(matchesScopePattern("preview-*", "prod")).toBe(false)
		expect.soft(matchesScopePattern("*preview*", "my-preview-env")).toBe(true)
		expect.soft(matchesScopePattern("a*b*c", "axbyc")).toBe(true)
		expect.soft(matchesScopePattern("a*b*c", "abc")).toBe(true)
		expect.soft(matchesScopePattern("a*b*c", "ac")).toBe(false)
		expect.soft(matchesScopePattern("a*a", "a")).toBe(false)
		expect.soft(matchesScopePattern("a*a", "aa")).toBe(true)

		// Empty scope allows everything, including missing deployment environments
		expect.soft(matchesEnvironmentScope("qa", EMPTY_ERROR_NOTIFICATION_SCOPE)).toBe(true)
		expect.soft(matchesEnvironmentScope(null, EMPTY_ERROR_NOTIFICATION_SCOPE)).toBe(true)
		expect.soft(matchesServiceScope("checkout-api", EMPTY_ERROR_NOTIFICATION_SCOPE)).toBe(true)

		// Allowlist requires a match; missing env fails closed
		const prodOnly = { environments: ["production", "prod"], excludeEnvironments: [] }
		expect.soft(matchesEnvironmentScope("production", prodOnly)).toBe(true)
		expect.soft(matchesEnvironmentScope("PROD", prodOnly)).toBe(true)
		expect.soft(matchesEnvironmentScope("qa", prodOnly)).toBe(false)
		expect.soft(matchesEnvironmentScope(null, prodOnly)).toBe(false)
		expect.soft(matchesEnvironmentScope("", prodOnly)).toBe(false)

		// Denylist suppresses matching envs (including globs) while keeping untagged envs eligible
		const excludeNonProd = { environments: [], excludeEnvironments: ["qa", "preview-*", "pr-*"] }
		expect.soft(matchesEnvironmentScope("production", excludeNonProd)).toBe(true)
		expect.soft(matchesEnvironmentScope(null, excludeNonProd)).toBe(true)
		expect.soft(matchesEnvironmentScope("QA", excludeNonProd)).toBe(false)
		expect.soft(matchesEnvironmentScope("preview-123", excludeNonProd)).toBe(false)
		expect.soft(matchesEnvironmentScope("pr-99", excludeNonProd)).toBe(false)

		// Exclude wins when both include and exclude match
		const allowThenExclude = {
			environments: ["prod*"],
			excludeEnvironments: ["prod-canary"],
		}
		expect.soft(matchesEnvironmentScope("production", allowThenExclude)).toBe(true)
		expect.soft(matchesEnvironmentScope("prod-canary", allowThenExclude)).toBe(false)

		// Service allowlist and denylist
		const serviceScope = {
			serviceNames: ["checkout-*", "payments"],
			excludeServiceNames: ["checkout-sandbox"],
		}
		expect.soft(matchesServiceScope("checkout-api", serviceScope)).toBe(true)
		expect.soft(matchesServiceScope("PAYMENTS", serviceScope)).toBe(true)
		expect.soft(matchesServiceScope("checkout-sandbox", serviceScope)).toBe(false)
		expect.soft(matchesServiceScope("billing", serviceScope)).toBe(false)
	})

	it("suppresses out-of-scope environments and services for both open and resolve notifications", () => {
		const scope = {
			environments: [],
			excludeEnvironments: ["qa", "preview-*"],
			serviceNames: [],
			excludeServiceNames: ["noisy-worker"],
		}

		// Multi-env open tick: qa and preview-42 are filtered out; only prod notifies
		expect
			.soft(
				planOpenErrorNotifications({
					orgId: "org_1",
					incidentId: "inc_1",
					serviceName: "checkout-api",
					totalCount: 10,
					observations: [
						{ deploymentEnv: "qa", count: 4, serviceVersions: [] },
						{ deploymentEnv: "preview-42", count: 3, serviceVersions: [] },
						{ deploymentEnv: "prod", count: 3, serviceVersions: [] },
					],
					defaultDestinationIds: [DEST_FALLBACK],
					environmentRoutes: ROUTES,
					scope,
				}),
			)
			.toEqual([
				{
					deploymentEnv: "prod",
					deliveryKey: "err:org_1:inc_1:open:env:prod",
					destinationIds: [DEST_SHARED],
					count: 3,
				},
			])

		// Excluded service sends zero notifications even in production
		expect
			.soft(
				planOpenErrorNotifications({
					orgId: "org_1",
					incidentId: "inc_2",
					serviceName: "noisy-worker",
					totalCount: 5,
					observations: [{ deploymentEnv: "prod", count: 5, serviceVersions: [] }],
					defaultDestinationIds: [DEST_FALLBACK],
					environmentRoutes: ROUTES,
					scope,
				}),
			)
			.toEqual([])

		// Resolve honors the same environment and service scoping
		expect
			.soft(
				planResolveErrorNotifications({
					orgId: "org_1",
					incidentId: "inc_1",
					serviceName: "checkout-api",
					totalCount: 10,
					deploymentEnvs: ["qa", "preview-42", "prod"],
					defaultDestinationIds: [DEST_FALLBACK],
					environmentRoutes: ROUTES,
					scope,
				}),
			)
			.toEqual([
				{
					deploymentEnv: "prod",
					deliveryKey: "err:org_1:inc_1:resolve:env:prod",
					destinationIds: [DEST_SHARED],
					count: 10,
				},
			])

		expect
			.soft(
				planResolveErrorNotifications({
					orgId: "org_1",
					incidentId: "inc_2",
					serviceName: "noisy-worker",
					totalCount: 5,
					deploymentEnvs: ["prod"],
					defaultDestinationIds: [DEST_FALLBACK],
					environmentRoutes: ROUTES,
					scope,
				}),
			)
			.toEqual([])
	})

	it("evaluates service scope against per-observation reporting services across cross-service merges", () => {
		const scope = {
			environments: ["prod"],
			excludeEnvironments: [],
			serviceNames: [],
			excludeServiceNames: ["noisy-worker"],
		}

		// Excluded reporting service merged into an allowed surviving issue (`checkout-api`) is suppressed
		expect
			.soft(
				planOpenErrorNotifications({
					orgId: "org_1",
					incidentId: "inc_merged_1",
					serviceName: "checkout-api",
					totalCount: 4,
					observations: [
						{ deploymentEnv: "prod", serviceName: "noisy-worker", count: 4, serviceVersions: [] },
					],
					defaultDestinationIds: [DEST_FALLBACK],
					environmentRoutes: ROUTES,
					scope,
				}),
			)
			.toEqual([])

		// When both excluded and included services report in prod, only the included service's count notifies
		expect
			.soft(
				planOpenErrorNotifications({
					orgId: "org_1",
					incidentId: "inc_merged_2",
					serviceName: "checkout-api",
					totalCount: 7,
					observations: [
						{ deploymentEnv: "prod", serviceName: "noisy-worker", count: 5, serviceVersions: [] },
						{ deploymentEnv: "prod", serviceName: "checkout-api", count: 2, serviceVersions: [] },
					],
					defaultDestinationIds: [DEST_FALLBACK],
					environmentRoutes: ROUTES,
					scope,
				}),
			)
			.toEqual([
				{
					deploymentEnv: "prod",
					deliveryKey: "err:org_1:inc_merged_2:open:env:prod",
					destinationIds: [DEST_SHARED],
					count: 2,
				},
			])

		const scopes = extractTriggeringScopes(
			[
				{ deploymentEnv: "prod", serviceName: "noisy-worker", count: 4, serviceVersions: [] },
				{ deploymentEnv: "PROD", serviceName: "NOISY-WORKER", count: 1, serviceVersions: [] },
			],
			"checkout-api",
		)
		expect.soft(scopes).toEqual([{ serviceName: "noisy-worker", deploymentEnv: "prod" }])

		// Auto-resolve honors triggeringScopes so excluded reporting service stays silent
		expect
			.soft(
				planResolveErrorNotifications({
					orgId: "org_1",
					incidentId: "inc_merged_1",
					serviceName: "checkout-api",
					totalCount: 4,
					deploymentEnvs: ["prod"],
					triggeringScopes: scopes,
					defaultDestinationIds: [DEST_FALLBACK],
					environmentRoutes: ROUTES,
					scope,
				}),
			)
			.toEqual([])
	})
})
