import { expect, it } from "vitest"
import {
	AlertDeliveryAuthError,
	AlertDeliveryError,
	AlertDeliveryTargetMissingError,
	IntegrationsUpstreamError,
} from "@maple/domain/http"
import { SearchConsoleApiError } from "@maple/backend-integrations/google-search-console/client"
import { RailwayApiError } from "@maple/backend-integrations/railway/errors"
import { SupabaseApiError } from "@maple/backend-integrations/supabase/api"
import { VendorHttpError } from "@maple/backend-platform/vendor-http"
import { isAnticipatedAlertingFailure } from "./expected-failures"

const costFailure = (reason: "rate_limited" | "upstream" | "auth") => ({
	_tag: "@maple/backend/cost/CostProviderError",
	message: "m",
	provider: "openai",
	reason,
	requests: 0,
})

it("isAnticipatedAlertingFailure", () => {
	// treats a cost provider's rate limit as expected and its other failures as errors
	expect.soft(isAnticipatedAlertingFailure(costFailure("rate_limited"))).toBe(true)
	expect.soft(isAnticipatedAlertingFailure(costFailure("upstream"))).toBe(false)
	expect.soft(isAnticipatedAlertingFailure(costFailure("auth"))).toBe(false)

	// keeps a destination's revoked credentials, deleted target and 5xx off error tracking
	const fields = { message: "m", destinationType: "webhook" } as const
	expect
		.soft(isAnticipatedAlertingFailure(new AlertDeliveryAuthError({ ...fields, providerStatus: 401 })))
		.toBe(true)
	expect
		.soft(
			isAnticipatedAlertingFailure(
				new AlertDeliveryTargetMissingError({ ...fields, providerStatus: 404 }),
			),
		)
		.toBe(true)
	expect
		.soft(isAnticipatedAlertingFailure(new AlertDeliveryError({ ...fields, providerStatus: 503 })))
		.toBe(true)
	// A timeout or a send that never got an answer may be ours.
	expect.soft(isAnticipatedAlertingFailure(new AlertDeliveryError(fields))).toBe(false)
	expect
		.soft(isAnticipatedAlertingFailure(new AlertDeliveryError({ ...fields, providerStatus: 429 })))
		.toBe(false)

	// treats an integration vendor's outage as expected, but not an answer we could not decode
	const vendor = (kind: VendorHttpError["kind"]) =>
		new IntegrationsUpstreamError({
			message: "m",
			cause: new VendorHttpError({ message: "m", kind, peerService: "cloudflare" }),
		})
	expect.soft(isAnticipatedAlertingFailure(vendor("upstream"))).toBe(true)
	expect.soft(isAnticipatedAlertingFailure(vendor("timeout"))).toBe(true)
	expect.soft(isAnticipatedAlertingFailure(vendor("rate_limited"))).toBe(true)
	expect.soft(isAnticipatedAlertingFailure(vendor("invalid_response"))).toBe(false)
	// Maple's own ingest timing out is not the vendor's.
	expect.soft(isAnticipatedAlertingFailure(new IntegrationsUpstreamError({ message: "m" }))).toBe(false)

	expect
		.soft(isAnticipatedAlertingFailure(new SearchConsoleApiError({ message: "m", kind: "timeout" })))
		.toBe(true)
	expect
		.soft(
			isAnticipatedAlertingFailure(
				new SearchConsoleApiError({ message: "m", kind: "invalid_response" }),
			),
		)
		.toBe(false)
	expect
		.soft(isAnticipatedAlertingFailure(new SupabaseApiError({ message: "m", kind: "upstream" })))
		.toBe(true)
	expect
		.soft(isAnticipatedAlertingFailure(new SupabaseApiError({ message: "m", kind: "invalid_response" })))
		.toBe(false)
	expect
		.soft(isAnticipatedAlertingFailure(new RailwayApiError({ message: "m", kind: "upstream" })))
		.toBe(true)
	expect
		.soft(isAnticipatedAlertingFailure(new RailwayApiError({ message: "m", kind: "invalid_response" })))
		.toBe(false)
})
