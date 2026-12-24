import { v2RouteNotFoundBody } from "@maple/domain/http/v2"
import { Effect, String as Str } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"
import { Env } from "@maple/backend-platform/Env"

// Apart from `discovery.http`, which holds the whole v2 API: the query graph serves this 404 too.

/**
 * Lowest-precedence catch-all: find-my-way ranks a wildcard below every static
 * and parametric route, so this only fires when nothing else matched. Without
 * it the router's `RouteNotFound` surfaces as a bodyless 404, which an agent
 * cannot distinguish from "this resource does not exist".
 */
export const NotFoundRouter = HttpRouter.use((router) =>
	Effect.gen(function* () {
		const env = yield* Env
		const origin = Str.replace(/\/+$/, "")(env.MAPLE_API_BASE_URL)
		yield* router.add("*", "/*", (request) => {
			const path = Str.split("?")(request.url)[0] ?? request.url
			return Effect.succeed(
				HttpServerResponse.jsonUnsafe(
					{
						error: v2RouteNotFoundBody(request.method, path, {
							openApiUrl: `${origin}/openapi.json`,
							docsUrl: `${origin}/v2/docs`,
						}),
					},
					{ status: 404 },
				),
			)
		})
	}),
)
