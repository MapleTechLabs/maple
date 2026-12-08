import { Layer } from "effect"
import { HttpMiddleware } from "effect/http"

/** Skips self-traffic traces for `/health` and CORS preflights. */
export const SecurityAuditObservabilityLive = Layer.succeed(
	HttpMiddleware.TracerDisabledWhen,
	(request: { url: string; method: string }) => request.url === "/health" || request.method === "OPTIONS",
)
