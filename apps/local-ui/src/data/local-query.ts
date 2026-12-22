import type { CompiledQuery, CompiledQueryInput } from "@maple/query-engine/ch"
import {
	executeLocalQuery,
	LOCAL_ORG_ID,
	LocalQueryFailed,
	LocalQueryMalformedResponse,
	LocalQueryUnreachable,
	type LocalQueryError,
} from "@maple/query-engine/local"
import { Duration, Effect, type Option, Schedule, Schema } from "effect"
import type { HttpClient } from "effect/http"
import { toLoadFailure, type LoadFailure } from "@maple/views/data/load-failure"
import type { TimeBounds } from "../lib/time"

// Local queries as Effects: compile, POST `/local/query`, decode the rows.

const isLocalQueryUnreachable = Schema.is(LocalQueryUnreachable)
const isLocalQueryFailed = Schema.is(LocalQueryFailed)
const isLocalQueryMalformed = Schema.is(LocalQueryMalformedResponse)

const localDecodeFailure = (): LoadFailure => ({
	_tag: "@maple/local/errors/DecodeFailed",
	type: "api_error",
	code: "local_decode_failed",
	title: "Couldn't read local response",
	message: "Maple Local returned data in an unexpected format.",
	retryable: false,
	recovery: "contact_support",
})

/**
 * Classify a local query failure into a structured `LoadFailure`:
 * - `LocalQueryUnreachable`: retryable outage, enabling `ErrorState` auto-retry when `maple start` restarts
 * - 400/422 `LocalQueryFailed`: `invalid_request_error` with `fix_request` recovery
 * - 5xx `LocalQueryFailed`: retryable outage
 * - `LocalQueryMalformedResponse` / decode failures: non-retryable decode error
 */
export const localFailure = (error: unknown): LoadFailure => {
	if (isLocalQueryUnreachable(error)) {
		return {
			_tag: "@maple/local/errors/Unreachable",
			type: "api_error",
			code: "local_server_unreachable",
			title: "Maple Local is unreachable",
			message: "Maple Local isn't responding. Check that `maple start` is running.",
			retryable: true,
			recovery: "retry",
		}
	}
	if (isLocalQueryFailed(error)) {
		const message = error.detail || error.message
		if (error.status === 400 || error.status === 422) {
			return {
				_tag: "@maple/local/errors/InvalidQuery",
				type: "invalid_request_error",
				code: "local_query_invalid",
				title: "Invalid query",
				message,
				retryable: false,
				recovery: "fix_request",
			}
		}
		if (error.status >= 500) {
			return {
				_tag: "@maple/local/errors/ServerError",
				type: "api_error",
				code: "local_server_error",
				title: "Local query failed",
				message,
				retryable: true,
				recovery: "retry",
			}
		}
		if (error.status === 401) {
			return {
				_tag: "@maple/local/errors/Unauthenticated",
				type: "authentication_error",
				code: "local_unauthenticated",
				title: "Authentication required",
				message,
				retryable: false,
				recovery: "reauthenticate",
			}
		}
		if (error.status === 403) {
			return {
				_tag: "@maple/local/errors/Forbidden",
				type: "permission_error",
				code: "local_forbidden",
				title: "Query not allowed",
				message,
				retryable: false,
				recovery: "request_access",
			}
		}
		if (error.status === 404) {
			return {
				_tag: "@maple/local/errors/NotFound",
				type: "not_found_error",
				code: "local_not_found",
				title: "Not found",
				message,
				retryable: false,
				recovery: "none",
			}
		}
		if (error.status === 429) {
			return {
				_tag: "@maple/local/errors/RateLimited",
				type: "rate_limit_error",
				code: "local_rate_limited",
				title: "Too many requests",
				message,
				retryable: true,
				recovery: "retry",
			}
		}
		return {
			_tag: "@maple/local/errors/LoadFailed",
			type: "api_error",
			code: "local_query_failed",
			title: "Couldn't load data",
			message,
			retryable: false,
			recovery: "retry",
		}
	}
	if (isLocalQueryMalformed(error) || Schema.isSchemaError(error)) {
		return localDecodeFailure()
	}
	if (
		typeof error === "object" &&
		error !== null &&
		"message" in error &&
		typeof (error as { readonly message: unknown }).message === "string" &&
		!("_tag" in error)
	) {
		return {
			_tag: "@maple/local/errors/LoadFailed",
			type: "api_error",
			code: "local_query_failed",
			title: "Couldn't load data",
			message: (error as { readonly message: string }).message,
			retryable: false,
			recovery: "retry",
		}
	}
	return toLoadFailure(error)
}

const resolve = <T>(compiled: CompiledQueryInput<T>): Effect.Effect<CompiledQuery<T>, LoadFailure> =>
	(Effect.isEffect(compiled) ? compiled : Effect.succeed(compiled)).pipe(Effect.mapError(localFailure))

/**
 * Retries with fixed delays: only a request that never got an
 * answer is retried, twice, after 1 s and 2 s.
 */
const retried = (sql: string, apiBase: string) =>
	executeLocalQuery(sql, apiBase).pipe(
		Effect.retry({
			schedule: Schedule.exponential(Duration.seconds(1)),
			times: 2,
			while: (error: LocalQueryError) => error._tag === "@maple/query-engine/LocalQueryUnreachable",
		}),
	)

const run = (sql: string, apiBase: string) => retried(sql, apiBase).pipe(Effect.mapError(localFailure))

/** `executeLocalCompiledQuery`: every row, decoded with the query's own row schema. */
export const queryRows = <T>(
	compiled: CompiledQueryInput<T>,
	apiBase: string,
): Effect.Effect<ReadonlyArray<T>, LoadFailure, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const query = yield* resolve(compiled)
		const rows = yield* run(query.sql, apiBase)
		return yield* query.decodeRows(rows).pipe(Effect.mapError(localDecodeFailure))
	})

/**
 * `queryRows` for a table a store may predate: a store from before its schema version has no
 * such table, and reads as having no rows. Any other failure still fails.
 */
export const queryRowsIfTableExists = <T>(
	compiled: CompiledQueryInput<T>,
	apiBase: string,
): Effect.Effect<ReadonlyArray<T>, LoadFailure, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const query = yield* resolve(compiled)
		const rows = yield* retried(query.sql, apiBase).pipe(
			Effect.catchTag("@maple/query-engine/LocalQueryFailed", (error) =>
				error.type === "UNKNOWN_TABLE" ? Effect.succeed([]) : Effect.fail(error),
			),
			Effect.mapError(localFailure),
		)
		return yield* query.decodeRows(rows).pipe(Effect.mapError(localDecodeFailure))
	})

/** The first row of a compiled query, if any. */
export const queryFirstRow = <T>(
	compiled: CompiledQueryInput<T>,
	apiBase: string,
): Effect.Effect<Option.Option<T>, LoadFailure, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const query = yield* resolve(compiled)
		const rows = yield* run(query.sql, apiBase)
		return yield* query.decodeFirstRow(rows).pipe(Effect.mapError(localDecodeFailure))
	})

/** `localParams`: the org and window nearly every local query compiles with. */
export const localParams = (bounds: TimeBounds) => ({
	orgId: LOCAL_ORG_ID,
	startTime: bounds.startTime,
	endTime: bounds.endTime,
})
