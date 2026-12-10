import { HttpServerResponse } from "effect/http"

/** Plain-text HTTP response with an explicit status code, shared by webhook receivers. */
export const textResponse = (body: string, status: number) => HttpServerResponse.text(body, { status })
