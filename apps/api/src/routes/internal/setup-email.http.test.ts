import * as Policy from "@maple/domain/policy"
import { assert, describe, it } from "@effect/vitest"
import {
	ApiSchemaErrors,
	ApiUnexpectedErrors,
	CurrentTenant,
	OrganizationProviderError,
	OrgId,
	SendSetupEmailResponse,
	SetupEmailApiGroup,
	UserId,
} from "@maple/domain/http"
import { SetupEmailService } from "@maple/backend-core/onboarding/SetupEmailService"
import { OrganizationService } from "@maple/backend-core/org/OrganizationService"
import { ApiErrorBoundaryLive } from "@maple/backend-platform/http/error-boundary"
import { Context, Effect, Layer, Schema } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { HttpSetupEmailLive } from "./setup-email.http"

class SetupEmailOnlyApi extends HttpApi.make("MapleInternalApi")
	.add(SetupEmailApiGroup)
	.middleware(ApiSchemaErrors)
	.middleware(ApiUnexpectedErrors) {}

const ORG_ID = Schema.decodeSync(OrgId)("org_setup_email_route")
const USER_ID = Schema.decodeSync(UserId)("user_setup_email_route")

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
					roles: [],
					permissions: Policy.grantsOf([]),
					authMode: "clerk",
				}),
			),
	}),
)

describe("POST /internal/onboarding/setup-email", () => {
	it.effect("still mails the signed-in member when the org's name cannot be read", () =>
		Effect.gen(function* () {
			const sent: Array<ReadonlyArray<string>> = []
			const routes = HttpApiBuilder.layer(SetupEmailOnlyApi).pipe(
				Layer.provide(HttpSetupEmailLive),
				Layer.provide(ApiErrorBoundaryLive),
				Layer.provideMerge(authorizationStub),
				Layer.provide([
					Layer.mock(OrganizationService)({
						retrieve: () => Effect.fail(new OrganizationProviderError({ message: "down" })),
					}),
					Layer.mock(SetupEmailService)({
						send: (orgId, userId, orgName) =>
							Effect.sync(() => {
								sent.push([orgId, userId, orgName])
								return new SendSetupEmailResponse({ isNew: true })
							}),
					}),
				]),
				Layer.provide(HttpServer.layerServices),
			)
			const { handler } = yield* Effect.acquireRelease(
				Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
				({ dispose }) => Effect.promise(dispose),
			)
			const response = yield* Effect.promise(() =>
				handler(
					new Request("http://maple.test/internal/onboarding/setup-email", {
						method: "POST",
						headers: { authorization: "Bearer test-token" },
					}),
					Context.empty(),
				),
			)
			assert.strictEqual(response.status, 200)
			assert.deepStrictEqual(yield* Effect.promise(() => response.json()), { isNew: true })
			assert.deepStrictEqual(sent, [[ORG_ID, USER_ID, "your organization"]])
		}),
	)
})
