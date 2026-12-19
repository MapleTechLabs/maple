import { HttpClientError, HttpClientRequest } from "effect/http"
import { describe, expect, it } from "vitest"
import { QueryEngineExecutionError } from "@maple/domain"
import {
	BillingConflictError,
	CostConnectionPersistenceError,
	CostConnectionValidationError,
} from "@maple/domain/http"
import { UnexpectedErrorTag, displayError, isUnexpectedError } from "./error-messages"

describe("displayError", () => {
	it("lets the tagged error redact its internal details", () => {
		const error = new QueryEngineExecutionError({
			message: "errorsByType query failed",
			causeMessage: "Code: 226. DB::Exception: Syntax error",
		})

		expect(displayError(error)).toMatchObject({
			title: "Query failed",
			message: "The aggregation query could not be completed.",
		})
	})

	it("keeps the reason a cost credential was refused, and hides what a failed save answered", () => {
		const refused = new CostConnectionValidationError({
			message: "This token can read 3 accounts. Create one limited to a single account.",
		})
		expect(displayError(refused).message).toBe(
			"This token can read 3 accounts. Create one limited to a single account.",
		)

		const failed = new CostConnectionPersistenceError({
			message: 'insert into "cost_connections" failed: connection reset',
		})
		expect(displayError(failed).message).toBe(
			"The credential could not be checked or saved right now. Try again in a few seconds.",
		)
	})

	it("automatically retries typed transport timeouts declared retryable", () => {
		const error = new HttpClientError.HttpClientError({
			reason: new HttpClientError.TransportError({
				request: HttpClientRequest.get("https://api.maple.dev/v2/services"),
				cause: new DOMException("timed out", "TimeoutError"),
			}),
		})
		const displayed = displayError(error)

		expect(displayed).toMatchObject({
			_tag: "@maple/web/errors/TimeoutError",
			message: "The API did not respond in time. Try again when you're ready.",
			retryable: true,
			recovery: "retry",
		})
	})

	it("does not interpret raw tags or human-readable messages", () => {
		for (const error of [
			{ _tag: "@maple/http/errors/DashboardNotFoundError", message: "No such dashboard." },
			new Error("Failed to fetch"),
			new Error("request timed out"),
		]) {
			expect(displayError(error)._tag).toBe(UnexpectedErrorTag)
		}
	})

	it("keeps unknown text out of the public fallback", () => {
		const displayed = displayError("postgres://secret@internal:5432 failed")

		expect(isUnexpectedError(displayed)).toBe(true)
		expect(displayed.message).not.toContain("postgres")
	})
})

// Billing failures carry their public presentation on the error class, so the
// settings screens need no per-tag switch — `displayError(err).message` is the
// whole mapping. These pin that, since a regression here would silently send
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
