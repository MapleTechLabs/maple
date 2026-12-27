// BOUNDARY-FILE: This module owns unparsed external values and narrows them before domain use.
import * as Context from "effect/Context"
import * as Clock from "effect/Clock"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import {
	MapleApiProtocolError,
	MapleApiRequestEncodingError,
	MapleApiResponseDecodeError,
	MapleApiResponseReadError,
	MapleApiTransportError,
	MaplePublicErrorBodySchema,
	isMapleApiResponseError,
	makeMapleApiResponseError,
	type MapleApiResponseError,
	type MapleError,
	type MaplePublicErrorType,
} from "./errors"
import { MapleEnvironment } from "./MapleEnvironment"
import { DateTime, Number as Num, Option, String as Str } from "effect"

/**
 * Thin JSON client for the Maple public v2 API.
 *
 * Providers call these instead of a generated client so the package ships
 * with zero runtime dependencies beyond `effect`. Responses are returned as
 * parsed JSON (`unknown`); each provider decodes just the fields it needs.
 *
 * Declared non-2xx responses retain the server's complete public error body.
 * Retry behavior comes from that body rather than being inferred from status.
 */
export interface MapleApiContract {
	readonly get: (path: string) => Effect.Effect<unknown, MapleError>
	readonly post: (path: string, body?: unknown) => Effect.Effect<unknown, MapleError>
	readonly patch: (path: string, body: unknown) => Effect.Effect<unknown, MapleError>
	readonly put: (path: string, body: unknown) => Effect.Effect<unknown, MapleError>
	readonly delete: (path: string) => Effect.Effect<unknown, MapleError>
	/**
	 * POSTs raw bytes (a file upload) as the body; `path` carries any query string. Sent again after a
	 * 5xx or a lost connection, so the endpoint must replace an earlier copy of the same upload.
	 */
	readonly upload: (
		path: string,
		body: Uint8Array,
		contentType: string,
	) => Effect.Effect<unknown, MapleError>
}

export class MapleApi extends Context.Service<MapleApi, MapleApiContract>()("Maple::Api") {}

const ErrorEnvelope = Schema.Struct({ error: MaplePublicErrorBodySchema })
const decodeErrorEnvelope = Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorEnvelope))
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))

const errorTypeForStatus = (status: number): MaplePublicErrorType | undefined => {
	switch (status) {
		case 400:
		case 413:
			return "invalid_request_error"
		case 401:
			return "authentication_error"
		case 402:
			return "payment_error"
		case 403:
			return "permission_error"
		case 404:
			return "not_found_error"
		case 409:
			return "conflict_error"
		case 429:
			return "rate_limit_error"
		case 500:
		case 502:
		case 503:
		case 504:
			return "api_error"
		default:
			return undefined
	}
}

const hasCoherentRetryPolicy = (error: {
	readonly retryable: boolean
	readonly recovery: string
	readonly retry_after_seconds?: number
	readonly retry_at?: string
}): boolean => {
	if (error.retryable !== (error.recovery === "retry")) return false
	return error.retryable || (error.retry_after_seconds === undefined && error.retry_at === undefined)
}

const errorFromResponse = Effect.fn("MapleApi.errorFromResponse")(function* (
	status: number,
	bodyText: string,
) {
	const envelope = yield* decodeErrorEnvelope(bodyText).pipe(
		Effect.mapError(
			() =>
				new MapleApiProtocolError({
					status,
					message: `Maple API returned an invalid error envelope with status ${status}`,
				}),
		),
	)
	const expectedType = errorTypeForStatus(status)
	if (expectedType === undefined || envelope.error.type !== expectedType) {
		return yield* new MapleApiProtocolError({
			status,
			message: `Maple API error type ${envelope.error.type} does not match status ${status}`,
		})
	}
	if (!hasCoherentRetryPolicy(envelope.error)) {
		return yield* new MapleApiProtocolError({
			status,
			message: `Maple API returned contradictory retry metadata with status ${status}`,
		})
	}
	return makeMapleApiResponseError(status, envelope.error)
})

const MAX_RETRIES = 6

const backoff = (attempt: number) =>
	Duration.millis(Num.ReducerMin.combine(Num.multiply(500, 2 ** attempt), 10_000))

/** The request may not have arrived, or its answer was lost or came from a gateway, not the API. */
const isLostAnswer = (error: MapleError): boolean =>
	Schema.is(MapleApiTransportError)(error) ||
	Schema.is(MapleApiResponseReadError)(error) ||
	(Schema.is(MapleApiProtocolError)(error) && error.status >= 500)

const retryDelay = Effect.fn("MapleApi.retryDelay")(function* (
	error: MapleApiResponseError,
	attempt: number,
) {
	if (error.error.retry_after_seconds !== undefined) {
		return Duration.seconds(error.error.retry_after_seconds)
	}
	if (error.error.retry_at !== undefined) {
		const retryAt = DateTime.make(error.error.retry_at)
		if (Option.isSome(retryAt)) {
			const now = yield* Clock.currentTimeMillis
			return Duration.millis(
				Num.ReducerMax.combine(0, Num.subtract(retryAt.value.epochMilliseconds, now)),
			)
		}
	}
	return backoff(attempt)
})

export const make = Effect.gen(function* () {
	const { baseUrl, apiKey } = yield* MapleEnvironment
	const httpClient = yield* HttpClient.HttpClient

	const request = (
		method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
		path: string,
		body?: unknown,
		raw?: { readonly bytes: Uint8Array; readonly contentType: string },
	) => {
		// A 429 was refused before the API acted on it, so a write is safe to send again. After a 5xx it may
		// already have been applied, which only an upload tolerates: a second copy replaces the first.
		const isUpload = raw !== undefined
		const canAutomaticallyRetry = (status: number) =>
			method === "GET" || method === "DELETE" || status === 429 || (isUpload && status >= 500)
		const execute: (attempt: number) => Effect.Effect<unknown, MapleError> = Effect.fn(
			"MapleApi.requestAttempt",
		)(function* (attempt: number) {
			return yield* Effect.gen(function* () {
				let req = HttpClientRequest.make(method)(`${baseUrl}${path}`).pipe(
					HttpClientRequest.setHeaders({
						Authorization: `Bearer ${Redacted.value(apiKey)}`,
						Accept: "application/json",
					}),
				)
				if (raw !== undefined) {
					req = HttpClientRequest.bodyUint8Array(req, raw.bytes, raw.contentType)
				} else if (body !== undefined) {
					req = yield* HttpClientRequest.bodyJson(req, body).pipe(
						Effect.mapError(
							(error) =>
								new MapleApiRequestEncodingError({
									message: "Failed to encode Maple API request body",
									cause: error,
								}),
						),
					)
				}
				const response = yield* httpClient.execute(req).pipe(
					Effect.mapError(
						(error) =>
							new MapleApiTransportError({
								message: `Maple API request failed: ${error.message}`,
								cause: error,
							}),
					),
				)
				// Drain the body either way so the connection is released.
				const text = yield* response.text.pipe(
					Effect.mapError(
						(error) =>
							new MapleApiResponseReadError({
								status: response.status,
								message: `Failed to read response: ${error.message}`,
								cause: error,
							}),
					),
				)
				if (response.status >= 200 && response.status < 300) {
					if (text.length === 0) return undefined
					return yield* decodeJson(text).pipe(
						Effect.mapError(
							() =>
								new MapleApiResponseDecodeError({
									status: response.status,
									message: `Maple API returned invalid JSON (status ${response.status})`,
								}),
						),
					)
				}
				const error = yield* errorFromResponse(response.status, text)
				return yield* Effect.fail(error)
			}).pipe(
				Effect.catch((error) =>
					isMapleApiResponseError(error) &&
					canAutomaticallyRetry(error.status) &&
					error.error.retryable &&
					attempt < MAX_RETRIES
						? retryDelay(error, attempt).pipe(
								Effect.flatMap((delay) => Effect.sleep(delay)),
								Effect.andThen(execute(Num.increment(attempt))),
							)
						: isUpload && isLostAnswer(error) && attempt < MAX_RETRIES
							? Effect.andThen(Effect.sleep(backoff(attempt)), execute(Num.increment(attempt)))
							: Effect.fail(error),
				),
			)
		})

		return execute(0)
	}

	return {
		get: (path: string) => request("GET", path),
		post: (path: string, body?: unknown) => request("POST", path, body),
		patch: (path: string, body: unknown) => request("PATCH", path, body),
		put: (path: string, body: unknown) => request("PUT", path, body),
		delete: (path: string) => request("DELETE", path),
		upload: (path: string, bytes: Uint8Array, contentType: string) =>
			request("POST", path, undefined, { bytes, contentType }),
	}
})

/**
 * Construct the Maple API client from caller-supplied {@link MapleEnvironment}
 * and {@link HttpClient.HttpClient} services.
 *
 * This is the open composition seam used by `providersWithDependencies()`.
 * Use {@link MapleApiLive} when the runtime's global `fetch` is the desired
 * transport.
 */
export const MapleApiFromHttpClient = () => Layer.effect(MapleApi, make)

/** Live client: caller-supplied {@link MapleEnvironment} + the runtime's global `fetch`. */
export const MapleApiLive = () => MapleApiFromHttpClient().pipe(Layer.provide(FetchHttpClient.layer))

/**
 * Fetch every page of a v2 list endpoint (`{ object: "list", data, has_more,
 * next_cursor }`), following cursors until exhausted.
 */
export const listAll = (
	api: MapleApiContract,
	path: string,
): Effect.Effect<ReadonlyArray<unknown>, MapleError> => {
	const sep = Str.includes("?")(path) ? "&" : "?"
	const fetchFrom = (
		cursor: string | null,
		items: ReadonlyArray<unknown>,
	): Effect.Effect<ReadonlyArray<unknown>, MapleError> =>
		Effect.flatMap(
			api.get(
				cursor === null
					? `${path}${sep}limit=100`
					: `${path}${sep}limit=100&cursor=${encodeURIComponent(cursor)}`,
			),
			(response) => {
				const page = response as {
					data?: ReadonlyArray<unknown>
					has_more?: boolean
					next_cursor?: string | null
				}
				const collected = [...items, ...(page.data ?? [])]
				return page.has_more === true && typeof page.next_cursor === "string"
					? fetchFrom(page.next_cursor, collected)
					: Effect.succeed(collected)
			},
		)
	return fetchFrom(null, [])
}
