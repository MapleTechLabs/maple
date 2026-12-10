import { describe, expect, it } from "vitest"
import {
	AlertDeliveryAuthError,
	AlertDeliveryError,
	AlertDeliveryRejectedError,
	AlertDeliveryTargetMissingError,
	IntegrationsUpstreamError,
} from "@maple/domain/http"
import { CostProviderError } from "../cost/CostProvider"
import { SearchConsoleApiError } from "../integrations/google-search-console/client"
import { RailwayApiError } from "../integrations/railway/errors"
import { SupabaseApiError } from "../integrations/supabase/api"
import { VendorHttpError } from "../integrations/vendor-http"
import { DELIVERY_USAGE_LIMIT_CODE, isAnticipatedAlertingFailure } from "./expected-failures"

const costFailure = (reason: CostProviderError["reason"]) =>
	new CostProviderError({ message: "m", provider: "openai", reason, requests: 0 })

describe("isAnticipatedAlertingFailure", () => {
	it("keeps a destination's own plan limit off error tracking, but not other refusals", () => {
		const limit = new AlertDeliveryRejectedError({
			message: "m",
			destinationType: "linear",
			providerErrorCode: DELIVERY_USAGE_LIMIT_CODE,
		})
		const rejected = new AlertDeliveryRejectedError({ message: "m", destinationType: "webhook" })
		expect(isAnticipatedAlertingFailure(limit)).toBe(true)
		expect(isAnticipatedAlertingFailure(rejected)).toBe(false)
		expect(isAnticipatedAlertingFailure(new AlertDeliveryError({ message: "m" }))).toBe(false)
	})

	it("treats a cost provider's rate limit as expected and its other failures as errors", () => {
		expect(isAnticipatedAlertingFailure(costFailure("rate_limited"))).toBe(true)
		expect(isAnticipatedAlertingFailure(costFailure("upstream"))).toBe(false)
		expect(isAnticipatedAlertingFailure(costFailure("auth"))).toBe(false)
	})

	it("keeps a destination's revoked credentials, deleted target and 5xx off error tracking", () => {
		const fields = { message: "m", destinationType: "webhook" } as const
		expect(
			isAnticipatedAlertingFailure(new AlertDeliveryAuthError({ ...fields, providerStatus: 401 })),
		).toBe(true)
		expect(
			isAnticipatedAlertingFailure(
				new AlertDeliveryTargetMissingError({ ...fields, providerStatus: 404 }),
			),
		).toBe(true)
		expect(isAnticipatedAlertingFailure(new AlertDeliveryError({ ...fields, providerStatus: 503 }))).toBe(
			true,
		)
		// A timeout or a send that never got an answer may be ours.
		expect(isAnticipatedAlertingFailure(new AlertDeliveryError(fields))).toBe(false)
		expect(isAnticipatedAlertingFailure(new AlertDeliveryError({ ...fields, providerStatus: 429 }))).toBe(
			false,
		)
	})

	it("treats an integration vendor's outage as expected, but not an answer we could not decode", () => {
		const vendor = (kind: VendorHttpError["kind"]) =>
			new IntegrationsUpstreamError({
				message: "m",
				cause: new VendorHttpError({ message: "m", kind, peerService: "cloudflare" }),
			})
		expect(isAnticipatedAlertingFailure(vendor("upstream"))).toBe(true)
		expect(isAnticipatedAlertingFailure(vendor("timeout"))).toBe(true)
		expect(isAnticipatedAlertingFailure(vendor("rate_limited"))).toBe(true)
		expect(isAnticipatedAlertingFailure(vendor("invalid_response"))).toBe(false)
		// Maple's own ingest timing out is not the vendor's.
		expect(isAnticipatedAlertingFailure(new IntegrationsUpstreamError({ message: "m" }))).toBe(false)

		expect(
			isAnticipatedAlertingFailure(new SearchConsoleApiError({ message: "m", kind: "timeout" })),
		).toBe(true)
		expect(
			isAnticipatedAlertingFailure(
				new SearchConsoleApiError({ message: "m", kind: "invalid_response" }),
			),
		).toBe(false)
		expect(isAnticipatedAlertingFailure(new SupabaseApiError({ message: "m", kind: "upstream" }))).toBe(
			true,
		)
		expect(
			isAnticipatedAlertingFailure(new SupabaseApiError({ message: "m", kind: "invalid_response" })),
		).toBe(false)
		expect(isAnticipatedAlertingFailure(new RailwayApiError({ message: "m", kind: "upstream" }))).toBe(
			true,
		)
		expect(
			isAnticipatedAlertingFailure(new RailwayApiError({ message: "m", kind: "invalid_response" })),
		).toBe(false)
	})

	it("ignores values that are not tagged failures", () => {
		expect(isAnticipatedAlertingFailure(undefined)).toBe(false)
		expect(isAnticipatedAlertingFailure("rate_limited")).toBe(false)
	})
})
