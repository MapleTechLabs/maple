import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Layer, Schema } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { WarehouseQueryError } from "@maple/domain/http"
import { publicError, V2SchemaErrors, V2UnexpectedErrors } from "@maple/domain/http/v2"
import { V2TransportErrorBoundaryLive } from "./error-envelope"

const ResponseSchemaGroup = HttpApiGroup.make("responseSchema")
	.add(HttpApiEndpoint.get("invalidResponse", "/invalid-response", { success: Schema.String }))
	.add(
		HttpApiEndpoint.get("declared", "/declared", {
			success: Schema.String,
			error: publicError(WarehouseQueryError),
		}),
	)

class ResponseSchemaApi extends HttpApi.make("ResponseSchemaApi")
	.add(ResponseSchemaGroup)
	.middleware(V2SchemaErrors)
	.middleware(V2UnexpectedErrors) {}

const ResponseSchemaHandlersLive = HttpApiBuilder.group(ResponseSchemaApi, "responseSchema", (handlers) =>
	Effect.succeed(
		handlers
			.handle("invalidResponse", () => Effect.succeed(42 as never))
			.handle("declared", () =>
				Effect.fail(
					new WarehouseQueryError({
						message: "Memory limit (for query) exceeded",
						pipeName: "service_usage",
					}),
				),
			),
	),
)

const makeHarness = () => {
	const routes = HttpApiBuilder.layer(ResponseSchemaApi).pipe(
		Layer.provide(ResponseSchemaHandlersLive),
		Layer.provide(V2TransportErrorBoundaryLive),
	)
	return HttpRouter.toWebHandler(routes.pipe(Layer.provide(HttpServer.layerServices)), {
		disableLogger: true,
	})
}

describe("v2 response schema boundary", () => {
	it("logs response drift and returns a sanitized 500 envelope", async () => {
		const { handler, dispose } = makeHarness()
		try {
			const response = await handler(new Request("http://maple.test/invalid-response"), Context.empty())
			const body = await response.json()
			expect(response.status).toBe(500)
			expect(body).toEqual({
				error: {
					_tag: "@maple/http/v2/ResponseSchemaError",
					type: "api_error",
					code: "internal_error",
					title: "Something went wrong",
					message: "An unexpected error occurred on our end.",
					retryable: false,
					recovery: "contact_support",
				},
			})
			expect(JSON.stringify(body)).not.toContain("42")
		} finally {
			await dispose()
		}
	})
})
