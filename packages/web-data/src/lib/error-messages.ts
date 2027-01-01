// BOUNDARY-FILE: This module intentionally carries opaque values; callers decode them before domain use.
import { Number as Num, Cause, DateTime, Exit, Option, Schema, String as Str } from "effect"
import { HttpClientError } from "effect/http"
import {
	PublicHttpErrorBodySchema,
	type AnyPublicHttpErrorBody,
	type HttpErrorRecovery,
	type PublicHttpErrorType,
} from "@maple/domain/http"
import { isChunkLoadError } from "./chunk-reload"

export const NetworkErrorTag = "@maple/web/errors/NetworkError" as const
export const UnexpectedErrorTag = "@maple/web/errors/UnexpectedError" as const

export interface ClientErrorDefinition {
	readonly _tag: `@maple/web/errors/${string}`
	readonly type?: PublicHttpErrorType
	readonly code: string
	readonly title: string
	readonly message: string
	readonly retryable: boolean
	readonly recovery: HttpErrorRecovery
	readonly retry_after_seconds?: number
	readonly retry_at?: string
}

export const makeClientErrorBody = (definition: ClientErrorDefinition): AnyPublicHttpErrorBody => ({
	type: definition.type ?? "api_error",
	...definition,
})

/**
 * Shared so the warehouse layer can raise this same body as a typed failure —
 * `WarehouseUnreachableError` — rather than only reaching it by unwrapping a
 * cause chain. One copy, one tag, whichever way a dropped connection arrives.
 */
export const NetworkErrorBody = makeClientErrorBody({
	_tag: NetworkErrorTag,
	code: "network_unreachable",
	title: "Couldn't reach Maple API",
	message: "Maple's API is unreachable. Check your connection and try again.",
	retryable: true,
	recovery: "retry",
})

export const TimeoutErrorBody = makeClientErrorBody({
	_tag: "@maple/web/errors/TimeoutError",
	code: "request_timeout",
	title: "Request timed out",
	message: "The API did not respond in time. Try again when you're ready.",
	retryable: true,
	recovery: "retry",
})

const TimeoutError = TimeoutErrorBody

const HttpServerErrorBody = makeClientErrorBody({
	_tag: "@maple/web/errors/HttpServerError",
	type: "api_error",
	code: "http_server_error",
	title: "Service unavailable",
	message: "Maple's backend is unavailable. Try again in a moment.",
	retryable: true,
	recovery: "retry",
})

const HttpAuthenticationErrorBody = makeClientErrorBody({
	_tag: "@maple/web/errors/HttpAuthenticationError",
	type: "authentication_error",
	code: "unauthenticated",
	title: "Sign in required",
	message: "Your session expired. Sign in again to continue.",
	retryable: false,
	recovery: "reauthenticate",
})

const HttpPermissionErrorBody = makeClientErrorBody({
	_tag: "@maple/web/errors/HttpPermissionError",
	type: "permission_error",
	code: "forbidden",
	title: "Access denied",
	message: "You don't have permission to access this resource.",
	retryable: false,
	recovery: "request_access",
})

const HttpNotFoundErrorBody = makeClientErrorBody({
	_tag: "@maple/web/errors/HttpNotFoundError",
	type: "not_found_error",
	code: "not_found",
	title: "Not found",
	message: "The requested resource could not be found.",
	retryable: false,
	recovery: "none",
})

const HttpInvalidRequestErrorBody = makeClientErrorBody({
	_tag: "@maple/web/errors/HttpInvalidRequestError",
	type: "invalid_request_error",
	code: "invalid_request",
	title: "Invalid request",
	message: "The request could not be processed. Check your input and try again.",
	retryable: false,
	recovery: "fix_request",
})

const parseRetryAfter = (
	headers: Readonly<Record<string, string>> | undefined,
): { readonly retry_after_seconds?: number; readonly retry_at?: string } => {
	const raw = headers?.["retry-after"]
	if (raw === undefined) return {}
	const trimmed = Str.trim(raw)
	if (/^\d+$/.test(trimmed)) {
		const seconds = Number.parseInt(trimmed, 10)
		return Number.isSafeInteger(seconds) && seconds > 0 ? { retry_after_seconds: seconds } : {}
	}
	return Option.match(DateTime.make(trimmed), {
		onNone: () => ({}),
		onSome: (dt) => ({ retry_at: DateTime.formatIso(dt) }),
	})
}

const httpStatusErrorBody = (
	status: number,
	headers?: Readonly<Record<string, string>>,
): AnyPublicHttpErrorBody | null => {
	if (status >= 500) return HttpServerErrorBody
	if (status === 429) {
		return makeClientErrorBody({
			_tag: "@maple/web/errors/RateLimitError",
			type: "rate_limit_error",
			code: "rate_limited",
			title: "Too many requests",
			message: "Too many requests right now. Wait a moment before trying again.",
			retryable: true,
			recovery: "retry",
			...parseRetryAfter(headers),
		})
	}
	if (status === 401) return HttpAuthenticationErrorBody
	if (status === 403) return HttpPermissionErrorBody
	if (status === 404) return HttpNotFoundErrorBody
	if (status === 400 || status === 422) return HttpInvalidRequestErrorBody
	return null
}

const InvalidUrlError = makeClientErrorBody({
	_tag: "@maple/web/errors/InvalidUrlError",
	code: "invalid_request_url",
	title: "This request could not be sent",
	message: "Reload Maple. If the problem continues, contact support.",
	retryable: false,
	recovery: "refresh",
})

const HttpRequestError = makeClientErrorBody({
	_tag: "@maple/web/errors/HttpRequestError",
	code: "http_request_failed",
	title: "Couldn't complete request",
	message: "Couldn't complete this request. Try again or reload the page.",
	retryable: false,
	recovery: "refresh",
})

const StaleChunkError = makeClientErrorBody({
	_tag: "@maple/web/errors/StaleChunkError",
	code: "stale_chunk",
	title: "Maple was updated",
	message: "Reload to use the latest version.",
	retryable: false,
	recovery: "refresh",
})

const UnexpectedError = makeClientErrorBody({
	_tag: UnexpectedErrorTag,
	code: "unexpected_error",
	title: "Couldn't complete request",
	message: "Maple hit an unexpected error. Try again or reload the page.",
	retryable: false,
	recovery: "refresh",
})

const isPublicErrorBody = Schema.is(PublicHttpErrorBodySchema)

const unwrap = (error: unknown): unknown => {
	if (Cause.isCause(error)) return Option.getOrElse(Cause.findErrorOption(error), () => error)
	if (Exit.isExit(error)) return Option.getOrElse(Exit.findErrorOption(error), () => error)
	return error
}

const nestedCause = (value: unknown): unknown =>
	typeof value === "object" && value !== null && "cause" in value
		? (value as { readonly cause: unknown }).cause
		: undefined

/** Read the public body shared by decoded HTTP responses and live tagged errors. */
export const publicError = (input: unknown): AnyPublicHttpErrorBody | null => {
	const value = unwrap(input)
	if (isPublicErrorBody(value)) return value
	if (typeof value !== "object" || value === null || !("error" in value)) return null
	const body = (value as { readonly error: unknown }).error
	return isPublicErrorBody(body) ? body : null
}

const isTimeoutException = (value: unknown): boolean =>
	typeof DOMException !== "undefined" && value instanceof DOMException && value.name === "TimeoutError"

const WAREHOUSE_QUERY_ERROR_TAG = "@maple/web/errors/WarehouseQueryError"

const displayErrorInternal = (input: unknown, depth: number): AnyPublicHttpErrorBody => {
	const value = unwrap(input)
	const declared = publicError(value)
	if (declared !== null) {
		// Generic WarehouseQueryError wrappers must not shadow a more specific nested failure
		// (e.g. TimeoutError, TransportError, or an HTTP status error inside `cause`).
		if (declared._tag === WAREHOUSE_QUERY_ERROR_TAG) {
			const cause = nestedCause(value)
			if (depth < 4 && cause !== undefined && cause !== value) {
				const nested = displayErrorInternal(cause, Num.increment(depth))
				if (nested._tag !== UnexpectedErrorTag && nested._tag !== HttpRequestError._tag) return nested
			}
		}
		return declared
	}

	if (HttpClientError.isHttpClientError(value)) {
		if (value.reason._tag === "TransportError") {
			return isTimeoutException(value.reason.cause) ? TimeoutError : NetworkErrorBody
		}
		if (value.reason._tag === "InvalidUrlError") return InvalidUrlError
		if (
			value.reason._tag === "StatusCodeError" ||
			value.reason._tag === "DecodeError" ||
			value.reason._tag === "EmptyBodyError"
		) {
			const classified = httpStatusErrorBody(
				value.reason.response.status,
				value.reason.response.headers,
			)
			if (classified !== null) return classified
		}
		return HttpRequestError
	}

	if (isChunkLoadError(value)) return StaleChunkError

	const cause = nestedCause(value)
	if (depth < 4 && cause !== undefined && cause !== value) {
		const nested = displayErrorInternal(cause, Num.increment(depth))
		if (nested._tag !== UnexpectedErrorTag) return nested
	}

	return UnexpectedError
}

// The statement the database quotes back is Maple's wrapped form of the author's query, often a page long.
const QUOTED_STATEMENT = /\s(?:in scope|While processing)\s[\s\S]*$/i
const SUGGESTION = /Maybe you meant: \[[^\]]*\]/i

/** A refused query's reason in one line: what is wrong and any suggestion, without the SQL around it. */
export const refusedSqlReason = (message: string): string => {
	const reason = Str.replace(/^(?:HTTP \d{3}: )?(?:\[Error\] )?/, "")(message)
	const head = Str.replace(/[\s:.]+$/, "")(Str.replace(QUOTED_STATEMENT, "")(reason))
	if (head === "" || head.length === reason.length) return reason
	return Option.match(Str.match(SUGGESTION)(reason), {
		onNone: () => `${head}.`,
		onSome: ([suggestion]) => `${head}. ${suggestion}.`,
	})
}

/** Resolve any application failure to the single safe public error contract. */
export const displayError = (input: unknown): AnyPublicHttpErrorBody => {
	const body = displayErrorInternal(input, 0)
	return body.code === "warehouse_invalid_sql" ? { ...body, message: refusedSqlReason(body.message) } : body
}

export const isUnexpectedError = (error: AnyPublicHttpErrorBody): boolean => error._tag === UnexpectedErrorTag
