import { assert, describe, it } from "@effect/vitest"
import {
	AuthorizationUnavailable,
	ElectricNotConfigured,
	ElectricUpstreamError,
	ElectricUpstreamUnreachable,
	errorResponse,
	Forbidden,
	type SyncError,
	SyncRequestInvalid,
	Unauthorized,
} from "./errors"

const cases: ReadonlyArray<{
	readonly name: string
	readonly error: SyncError
	readonly status: number
	readonly body: string
	readonly errorType: string
}> = [
	{
		name: "an unknown shape",
		error: new SyncRequestInvalid({ message: "Unknown or missing shape" }),
		status: 400,
		// The validation message IS the client-facing body — it says what to fix
		// and reveals nothing the caller did not already send.
		body: "Unknown or missing shape",
		errorType: "ShapeRequestInvalid",
	},
	{
		name: "an unresolved tenant",
		error: new Unauthorized({ message: "Clerk authentication failed: token expired" }),
		status: 401,
		// Deliberately NOT the error's message: why a token failed is for the span.
		body: "Unauthorized",
		errorType: "Unauthorized",
	},
	{
		name: "a forbidden organization or permission",
		error: new Forbidden({ message: "Access denied" }),
		status: 403,
		body: "Access denied",
		errorType: "Forbidden",
	},
	{
		name: "an unavailable auth provider",
		error: new AuthorizationUnavailable({ message: "Clerk returned 503" }),
		status: 503,
		body: "Authentication is temporarily unavailable",
		errorType: "AuthorizationUnavailable",
	},
	{
		name: "no ELECTRIC_URL (expected on self-hosted)",
		error: new ElectricNotConfigured({ message: "no url", reason: "missing_url" }),
		status: 503,
		body: "Electric sync is not configured",
		errorType: "ElectricConfigUnavailable",
	},
	{
		name: "half-configured Cloud credentials (a misconfiguration to chase down)",
		error: new ElectricNotConfigured({ message: "half", reason: "incoherent_credentials" }),
		status: 503,
		// Same response as above — traces tell them apart, clients do not need to.
		body: "Electric sync is not configured",
		errorType: "ElectricConfigIncoherent",
	},
	{
		name: "an unreachable upstream",
		error: new ElectricUpstreamUnreachable({ message: "ECONNREFUSED" }),
		status: 502,
		body: "Electric upstream unreachable",
		errorType: "ElectricUpstreamUnavailable",
	},
]

describe("errorResponse", () => {
	for (const testCase of cases) {
		it(`maps ${testCase.name} to ${testCase.status}`, () => {
			const response = errorResponse(testCase.error)
			assert.strictEqual(response.status, testCase.status)
			assert.strictEqual(response.body, testCase.body)
			assert.strictEqual(response.errorType, testCase.errorType)
			assert.strictEqual(response.headers["content-type"], "text/plain; charset=utf-8")
		})
	}

	it("passes an upstream 5xx through with its own status and body", () => {
		const response = errorResponse(
			new ElectricUpstreamError({
				message: "Electric returned 503",
				status: 503,
				body: "electric exploded",
				headers: { "cache-control": "public, max-age=60" },
			}),
		)
		assert.strictEqual(response.status, 503)
		assert.strictEqual(response.body, "electric exploded")
		assert.strictEqual(response.errorType, "ElectricUpstreamError")
	})

	/**
	 * A 5xx is still an org-scoped response sitting on a URL that is byte-identical
	 * for every tenant, so it goes through the same cache isolation a 2xx does.
	 */
	it("cache-isolates an upstream error response", () => {
		const response = errorResponse(
			new ElectricUpstreamError({
				message: "boom",
				status: 500,
				body: "boom",
				headers: { "cache-control": "public, max-age=60", "content-length": "4" },
			}),
		)
		assert.strictEqual(response.headers.vary, "Authorization")
		assert.strictEqual(response.headers["cache-control"], "private, max-age=60")
		assert.isUndefined(response.headers["content-length"])
	})
})
