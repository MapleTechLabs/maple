import * as Policy from "@maple/domain/policy"
// SAFETY-FILE: JSON in this test is emitted by the route under test before its fields are asserted.
import { describe, expect, it } from "@effect/vitest"
import {
	AiModelsInternalApiGroup,
	CurrentTenant,
	ApiSchemaErrors,
	ApiUnexpectedErrors,
} from "@maple/domain/http"

import { Context, Effect, Layer, Array as Arr, String as Str } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { ApiErrorBoundaryLive } from "@maple/backend-platform/http/error-boundary"
import { HttpAiModelsInternalLive } from "./ai-models.http"

class AiModelsOnlyApi extends HttpApi.make("MapleInternalApi")
	.add(AiModelsInternalApiGroup)
	.middleware(ApiSchemaErrors)
	.middleware(ApiUnexpectedErrors) {}

const TENANT = new CurrentTenant.TenantSchema({
	orgId: "org_ai_models" as CurrentTenant.TenantSchema["orgId"],
	userId: "user_ai_models" as CurrentTenant.TenantSchema["userId"],
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
})

const AuthorizationStubLayer = Layer.succeed(
	CurrentTenant.SessionAuthorization,
	CurrentTenant.SessionAuthorization.of({
		bearer: (httpEffect) => Effect.provideService(httpEffect, CurrentTenant.Context, TENANT),
	}),
)

const makeHarness = () => {
	const routes = HttpApiBuilder.layer(AiModelsOnlyApi).pipe(
		Layer.provide(HttpAiModelsInternalLive),
		Layer.provide(ApiErrorBoundaryLive),
		Layer.provideMerge(AuthorizationStubLayer),
	)
	const { handler, dispose } = HttpRouter.toWebHandler(
		routes.pipe(Layer.provide(HttpServer.layerServices)),
		{ disableLogger: true },
	)

	const postTo = async (path: string, body: unknown) => {
		// SAFETY: the handler's second argument is the Worker environment context,
		// and this route reads nothing out of it.
		const response = await handler(
			new Request(`http://maple.test/internal/ai-models/${path}`, {
				method: "POST",
				headers: { authorization: "Bearer test-token", "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
			Context.empty(),
		)
		return { status: response.status, body: JSON.parse(await response.text()) as Record<string, unknown> }
	}

	const post = (body: unknown) => postTo("detect", body)
	const postMany = async (body: unknown) => {
		const response = await postTo("detect-many", body)
		// SAFETY: same as the file header — the array is the route's own output.
		return { status: response.status, body: response.body as unknown as Array<Record<string, unknown>> }
	}

	return { post, postMany, dispose }
}

describe("POST /internal/ai-models/detect", () => {
	it("carries an unrecognised model's nulls as JSON null, which the icon lookup branches on", async () => {
		const harness = makeHarness()
		try {
			const response = await harness.post({ model: "my-azure-deployment" })
			expect(response.status).toBe(200)
			expect(response.body).toMatchObject({
				openRouterId: null,
				vendorSlug: null,
				vendorName: null,
				brandColor: null,
				family: null,
				source: "unknown",
			})
		} finally {
			await harness.dispose()
		}
	})

	it.each(["", "   ", Str.repeat(501)("x")])(
		"rejects %j as a schema error rather than resolving it",
		async (model) => {
			const harness = makeHarness()
			try {
				const response = await harness.post({ model })
				expect(response.status).toBe(400)
				expect(response.body._tag).toBe("@maple/http/v1/V1RequestValidationError")
			} finally {
				await harness.dispose()
			}
		},
	)
})

describe("POST /internal/ai-models/detect-many", () => {
	it("answers in request order, one entry per model", async () => {
		const harness = makeHarness()
		try {
			const response = await harness.postMany({
				models: ["claude-sonnet-4-5-20250929", "my-azure-deployment", "gpt-4o-mini"],
			})
			expect(response.status).toBe(200)
			expect(Arr.map(response.body, (model) => model.displayName)).toEqual([
				"Claude Sonnet 4.5",
				"My Azure Deployment",
				"GPT-4o-mini",
			])
			expect(Arr.map(response.body, (model) => model.family)).toEqual(["claude", null, null])
			// The brand travels as a light/dark pair, or null where none is listed.
			expect(Arr.map(response.body, (model) => model.brandColor)).toEqual([
				{ light: "#D97757", dark: "#D97757" },
				null,
				{ light: "#000000", dark: "#FFFFFF" },
			])
		} finally {
			await harness.dispose()
		}
	})
})
