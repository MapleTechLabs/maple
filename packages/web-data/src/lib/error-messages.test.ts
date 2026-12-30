import { HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http"
import { describe, expect, it } from "vitest"
import { QueryEngineExecutionError } from "@maple/domain"
import {
	BillingConflictError,
	CostConnectionPersistenceError,
	CostConnectionValidationError,
	WarehouseInvalidSqlError,
} from "@maple/domain/http"
import { UnexpectedErrorTag, displayError, isUnexpectedError, refusedSqlReason } from "./error-messages"
import { WarehouseQueryError, normalizeWarehouseError } from "../warehouse/effect-utils"

it("displayError", () => {
	{
		// lets the tagged error redact its internal details
		const error = new QueryEngineExecutionError({
			message: "errorsByType query failed",
			causeMessage: "Code: 226. DB::Exception: Syntax error",
		})

		expect.soft(displayError(error)).toMatchObject({
			title: "Query failed",
			message: "The aggregation query could not be completed.",
		})
	}
	{
		// keeps the reason a cost credential was refused, and hides what a failed save answered
		const refused = new CostConnectionValidationError({
			message: "This token can read 3 accounts. Create one limited to a single account.",
		})
		expect
			.soft(displayError(refused).message)
			.toBe("This token can read 3 accounts. Create one limited to a single account.")

		const failed = new CostConnectionPersistenceError({
			message: 'insert into "cost_connections" failed: connection reset',
		})
		expect
			.soft(displayError(failed).message)
			.toBe("The credential could not be checked or saved right now. Try again in a few seconds.")
	}
	{
		// automatically retries typed transport timeouts declared retryable
		const error = new HttpClientError.HttpClientError({
			reason: new HttpClientError.TransportError({
				request: HttpClientRequest.get("https://api.maple.dev/v2/services"),
				cause: new DOMException("timed out", "TimeoutError"),
			}),
		})
		const displayed = displayError(error)

		expect.soft(displayed).toMatchObject({
			_tag: "@maple/web/errors/TimeoutError",
			message: "The API did not respond in time. Try again when you're ready.",
			retryable: true,
			recovery: "retry",
		})
	}

	// does not interpret raw tags or human-readable messages
	for (const error of [
		{ _tag: "@maple/http/errors/DashboardNotFoundError", message: "No such dashboard." },
		new Error("Failed to fetch"),
		new Error("request timed out"),
	]) {
		expect.soft(displayError(error)._tag).toBe(UnexpectedErrorTag)
	}
	{
		// keeps unknown text out of the public fallback
		const displayed = displayError("postgres://secret@internal:5432 failed")

		expect.soft(isUnexpectedError(displayed)).toBe(true)
		expect.soft(displayed.message).not.toContain("postgres")
	}
})

// Billing failures carry their public presentation on the error class, so the
// settings screens need no per-tag switch — `displayError(err).message` is the
// whole mapping. These pin that, since a regression here would silently send

it("names a refused query's mistake without the statement Maple wrapped around it", () => {
	const refused = new WarehouseInvalidSqlError({
		pipeName: "rawSqlQuery",
		message:
			"HTTP 400: [Error] Unknown expression identifier `Events.Name` in scope SELECT * FROM ( SELECT Events.Name FROM traces WHERE (OrgId = 'org_a') ) AS maple_raw_sql_limited LIMIT 1001. Maybe you meant: ['EventsName']. (UNKNOWN_IDENTIFIER)",
	})
	expect
		.soft(displayError(refused).message)
		.toBe("Unknown expression identifier `Events.Name`. Maybe you meant: ['EventsName'].")

	// A syntax error keeps the position it names.
	const syntax = "Syntax error: failed at position 8 (FROM): FROM logs. Expected one of: list, number."
	expect.soft(refusedSqlReason(syntax)).toBe(syntax)
})
// every billing toast back to generic "unexpected error" copy.
describe("self-describing domain errors", () => {
	it("reads a redacted policy message rather than the upstream wording", () => {
		const body = displayError(
			new BillingConflictError({
				code: "already_attached",
				upstreamStatus: 409,
				message: "already attached",
			}),
		)
		expect(body._tag).toBe("@maple/http/errors/BillingConflictError")
		expect(body.message).not.toContain("already attached")
		expect(body.recovery).toBe("refresh")
		expect(body.retryable).toBe(false)
	})
})

describe("HttpClientError status classification and WarehouseQueryError unwrapping", () => {
	const req = HttpClientRequest.get("https://api.maple.dev/v2/services")
	const statusError = (status: number, headers?: Record<string, string>) =>
		new HttpClientError.HttpClientError({
			reason: new HttpClientError.StatusCodeError({
				request: req,
				response: HttpClientResponse.fromWeb(
					req,
					new Response("", headers === undefined ? { status } : { status, headers }),
				),
			}),
		})

	it("classifies HTTP status errors by status code", () => {
		for (const status of [500, 502, 503, 504]) {
			expect.soft(displayError(statusError(status)), `HTTP ${status}`).toMatchObject({
				type: "api_error",
				retryable: true,
				recovery: "retry",
			})
		}

		expect.soft(displayError(statusError(429, { "retry-after": "30" }))).toMatchObject({
			type: "rate_limit_error",
			retryable: true,
			recovery: "retry",
			retry_after_seconds: 30,
		})

		expect.soft(displayError(statusError(401))).toMatchObject({
			type: "authentication_error",
			retryable: false,
			recovery: "reauthenticate",
		})

		expect.soft(displayError(statusError(403))).toMatchObject({
			type: "permission_error",
			retryable: false,
			recovery: "request_access",
		})

		expect.soft(displayError(statusError(404))).toMatchObject({
			type: "not_found_error",
			retryable: false,
			recovery: "none",
		})

		for (const status of [400, 422]) {
			expect.soft(displayError(statusError(status)), `HTTP ${status}`).toMatchObject({
				type: "invalid_request_error",
				retryable: false,
				recovery: "fix_request",
			})
		}
	})

	it("does not let WarehouseQueryError shadow nested TimeoutError or TransportError", () => {
		const timeoutCause = new HttpClientError.HttpClientError({
			reason: new HttpClientError.TransportError({
				request: req,
				cause: new DOMException("timed out", "TimeoutError"),
			}),
		})
		const wrappedTimeout = new WarehouseQueryError({
			operation: "test",
			message: "timed out",
			cause: timeoutCause,
		})
		expect.soft(displayError(wrappedTimeout)).toMatchObject({
			_tag: "@maple/web/errors/TimeoutError",
			retryable: true,
			recovery: "retry",
		})

		const normalizedTimeout = normalizeWarehouseError("test", timeoutCause, false)
		expect.soft(displayError(normalizedTimeout)).toMatchObject({
			_tag: "@maple/web/errors/TimeoutError",
			retryable: true,
			recovery: "retry",
		})

		const transportCause = new HttpClientError.HttpClientError({
			reason: new HttpClientError.TransportError({
				request: req,
				cause: new TypeError("Failed to fetch"),
			}),
		})
		const wrappedTransport = new WarehouseQueryError({
			operation: "test",
			message: "Failed to fetch",
			cause: transportCause,
		})
		expect.soft(displayError(wrappedTransport)).toMatchObject({
			_tag: "@maple/web/errors/NetworkError",
			retryable: true,
			recovery: "retry",
		})
	})
})
