import {
	LocalQueryFailed,
	LocalQueryMalformedResponse,
	LocalQueryUnreachable,
} from "@maple/query-engine/local"
import { describe, expect, it } from "vitest"
import { localFailure } from "./local-query"

describe("localFailure", () => {
	it("maps LocalQueryUnreachable to a retryable outage so ErrorState auto-retries", () => {
		const failure = localFailure(
			new LocalQueryUnreachable({
				message: "Local Maple server is unreachable",
				cause: "ECONNREFUSED",
			}),
		)
		expect(failure).toMatchObject({
			type: "api_error",
			code: "local_server_unreachable",
			retryable: true,
			recovery: "retry",
		})
	})

	it("maps 400 and 422 LocalQueryFailed to non-retryable invalid_request_error", () => {
		for (const status of [400, 422]) {
			const failure = localFailure(
				new LocalQueryFailed({
					status,
					detail: "Syntax error",
					message: `Local query failed (${status})`,
				}),
			)
			expect.soft(failure, `HTTP ${status}`).toMatchObject({
				type: "invalid_request_error",
				retryable: false,
				recovery: "fix_request",
				message: "Syntax error",
			})
		}
	})

	it("maps 5xx LocalQueryFailed to a retryable outage", () => {
		const failure = localFailure(
			new LocalQueryFailed({ status: 503, detail: "busy", message: "Local query failed (503)" }),
		)
		expect(failure).toMatchObject({
			type: "api_error",
			retryable: true,
			recovery: "retry",
		})
	})

	it("maps malformed responses to a non-retryable decode failure", () => {
		const failure = localFailure(new LocalQueryMalformedResponse({ message: "not JSON" }))
		expect(failure).toMatchObject({
			type: "api_error",
			code: "local_decode_failed",
			retryable: false,
			recovery: "contact_support",
		})
	})
})
