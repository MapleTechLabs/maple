import { randomUUID } from "node:crypto"
import { afterEach, describe, expect, it } from "@effect/vitest"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDestinations } from "@maple/db/tables"
import {
	AlertDestinationId,
	ApiSchemaErrors,
	ApiUnexpectedErrors,
	CurrentTenant,
	ErrorsApiGroup,
	OrgId,
	RoleName,
	UserId,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Clock, Effect, Layer, Schema } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { ApiErrorBoundaryLive } from "@maple/backend-platform/http/error-boundary"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { ErrorActorsService } from "@maple/backend-errors/ErrorActorsService"
import { ErrorGroupingService } from "@maple/backend-errors/ErrorGroupingService"
import { ErrorIssueMergeService } from "@maple/backend-errors/ErrorIssueMergeService"
import { ErrorIssueReadModelsService } from "@maple/backend-errors/ErrorIssueReadModelsService"
import { ErrorIssueWorkflowService } from "@maple/backend-errors/ErrorIssueWorkflowService"
import { ErrorPolicyService } from "@maple/backend-errors/ErrorPolicyService"
import { ErrorsService } from "@maple/backend-errors/ErrorsService"
import { IssueFixVerificationService } from "@maple/backend-errors/IssueFixVerificationService"
import { HttpErrorsLive } from "./errors.http"

const createdDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(createdDbs))

class ErrorsOnlyApi extends HttpApi.make("MapleInternalApi")
	.add(ErrorsApiGroup)
	.middleware(ApiSchemaErrors)
	.middleware(ApiUnexpectedErrors) {}

const ORG_ID = Schema.decodeSync(OrgId)("org_errors_http_route")
const USER_ID = Schema.decodeSync(UserId)("user_errors_http_route")
const asDestinationId = Schema.decodeUnknownSync(AlertDestinationId)
const asRole = Schema.decodeSync(RoleName)

const makeHarness = (roles: ReadonlyArray<RoleName>) => {
	const db = createTestDb(createdDbs)
	const authorizationStub = Layer.succeed(
		CurrentTenant.SessionAuthorization,
		CurrentTenant.SessionAuthorization.of({
			bearer: (httpEffect) =>
				Effect.provideService(
					httpEffect,
					CurrentTenant.Context,
					new CurrentTenant.TenantSchema({
						orgId: ORG_ID,
						userId: USER_ID,
						roles,
						permissions: Policy.grantsOf(roles),
						authMode: "clerk",
					}),
				),
		}),
	)
	const services = Layer.mergeAll(
		ErrorPolicyService.layer.pipe(Layer.provide(db.layer)),
		Layer.mock(ErrorActorsService)({}),
		Layer.mock(ErrorGroupingService)({}),
		Layer.mock(ErrorIssueMergeService)({}),
		Layer.mock(ErrorIssueReadModelsService)({}),
		Layer.succeed(ErrorIssueWorkflowService, {} as never),
		Layer.mock(ErrorsService)({}),
		Layer.mock(IssueFixVerificationService)({}),
		db.layer,
	)
	const apiLayer = HttpApiBuilder.layer(ErrorsOnlyApi).pipe(
		Layer.provide(HttpErrorsLive),
		Layer.provide(ApiErrorBoundaryLive),
		Layer.provide(authorizationStub),
		Layer.provide(services),
		Layer.provide(HttpServer.layerServices),
	)
	return {
		dbLayer: db.layer,
		handler: () => HttpRouter.toWebHandler(apiLayer),
	}
}

describe("internal errors notification policy routes", () => {
	it.effect("GET and PUT /internal/errors/notification-policy persist environmentRoutes", () =>
		Effect.gen(function* () {
			const harness = makeHarness([asRole("org:admin")])
			const qaDest = asDestinationId(randomUUID())
			const alertsDest = asDestinationId(randomUUID())

			yield* Effect.gen(function* () {
				const database = yield* Database
				const now = yield* Clock.currentTimeMillis
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(AlertDestinations).values([
							{
								id: qaDest,
								orgId: ORG_ID,
								name: "#alerts-qa",
								type: "chat",
								enabled: true,
								configJson: {},
								secretCiphertext: "c",
								secretIv: "i",
								secretTag: "t",
								createdAt: now,
								updatedAt: now,
								createdBy: USER_ID,
								updatedBy: USER_ID,
							},
							{
								id: alertsDest,
								orgId: ORG_ID,
								name: "#alerts",
								type: "chat",
								enabled: true,
								configJson: {},
								secretCiphertext: "c",
								secretIv: "i",
								secretTag: "t",
								createdAt: now,
								updatedAt: now,
								createdBy: USER_ID,
								updatedBy: USER_ID,
							},
						]),
					),
				)
			}).pipe(Effect.provide(harness.dbLayer))

			const { handler, dispose } = harness.handler()
			try {
				const initialRes = yield* Effect.promise(() =>
					handler(new Request("http://test.local/internal/errors/notification-policy")),
				)
				expect(initialRes.status).toBe(200)
				const initial = (yield* Effect.promise(() => initialRes.json())) as Record<string, unknown>
				expect(initial.environmentRoutes).toEqual([])
				expect(initial.environments).toEqual([])
				expect(initial.excludeEnvironments).toEqual([])
				expect(initial.serviceNames).toEqual([])
				expect(initial.excludeServiceNames).toEqual([])

				const putRes = yield* Effect.promise(() =>
					handler(
						new Request("http://test.local/internal/errors/notification-policy", {
							method: "PUT",
							headers: { "content-type": "application/json" },
							body: JSON.stringify({
								enabled: true,
								destinationIds: [alertsDest],
								environmentRoutes: [
									{ environments: ["qa"], destinationIds: [qaDest] },
									{ environments: ["uat", "prod"], destinationIds: [alertsDest] },
								],
								environments: ["production", "PRODUCTION"],
								excludeEnvironments: ["qa", "preview-*"],
								serviceNames: ["checkout-api"],
								excludeServiceNames: ["noisy-cron"],
								notifyOnFirstSeen: false,
								notifyOnRegression: true,
							}),
						}),
					),
				)
				expect(putRes.status).toBe(200)
				const updated = (yield* Effect.promise(() => putRes.json())) as Record<string, unknown>
				expect(updated.destinationIds).toEqual([alertsDest])
				expect(updated.environmentRoutes).toEqual([
					{ environments: ["qa"], destinationIds: [qaDest] },
					{ environments: ["uat", "prod"], destinationIds: [alertsDest] },
				])
				expect(updated.environments).toEqual(["production"])
				expect(updated.excludeEnvironments).toEqual(["qa", "preview-*"])
				expect(updated.serviceNames).toEqual(["checkout-api"])
				expect(updated.excludeServiceNames).toEqual(["noisy-cron"])
				expect(updated.notifyOnFirstSeen).toBe(false)
				expect(updated.notifyOnRegression).toBe(true)
			} finally {
				yield* Effect.promise(() => dispose())
			}
		}),
	)

	it.effect(
		"forbids PUT /internal/errors/notification-policy for members without error_policy:manage",
		() =>
			Effect.gen(function* () {
				const harness = makeHarness([asRole("org:member")])
				const { handler, dispose } = harness.handler()
				try {
					const putRes = yield* Effect.promise(() =>
						handler(
							new Request("http://test.local/internal/errors/notification-policy", {
								method: "PUT",
								headers: { "content-type": "application/json" },
								body: JSON.stringify({ enabled: false }),
							}),
						),
					)
					expect(putRes.status).toBe(403)
				} finally {
					yield* Effect.promise(() => dispose())
				}
			}),
	)
})
