import { describe, expect, it } from "vitest"
import { ErrorNotificationEnvironmentRoute } from "@maple/domain/http"
import { AlertDestinationId } from "@maple/primitives"
import {
	deliveryKeyForErrorNotification,
	filterRegressingEnvironments,
	formatErrorNotificationDedupeKey,
	formatErrorNotificationGroupKey,
	formatErrorNotificationTitle,
	mergeEnvironmentObservations,
	normalizeEnvironmentRoutes,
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
})
