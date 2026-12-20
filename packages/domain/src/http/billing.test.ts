import { describe, expect, it } from "vitest"
import { Schema } from "effect"
import {
	AddBillingTaxIdRequest,
	BillingConflictError,
	BillingControls,
	BillingNotConfiguredError,
	BillingProfile,
	BillingProfileUnavailableError,
	BillingPaymentRequiredError,
	BillingRateLimitedError,
	BillingRequestError,
	BillingSpendLimit,
	BillingUpstreamError,
	BillingUsageAlert,
	mergeSpendLimits,
	UpdateBillingSpendLimit,
} from "./billing"
import { publicHttpErrorBody } from "./error-policy"

// Autumn omits a billing control's `enabled` when it holds the API default, and
// the two defaults differ. `autumn-js` injected them in its inbound Zod schemas
// (`z._default(boolean(), false)` for a spend limit, `z._default(boolean(),
// true)` for a usage alert), so nothing downstream ever saw the key missing.
// Without the same defaults here, every `getCustomer` on such an org 502s.
describe("billing control enabled defaults", () => {
	const decodeSpendLimit = Schema.decodeUnknownSync(BillingSpendLimit)
	const decodeUsageAlert = Schema.decodeUnknownSync(BillingUsageAlert)

	it("defaults a spend limit with no enabled key to disabled", () => {
		expect
			.soft(decodeSpendLimit({ featureId: "logs", limitType: "absolute", overageLimit: 250 }))
			.toMatchObject({ featureId: "logs", enabled: false })

		// defaults a usage alert with no enabled key to enabled
		expect
			.soft(decodeUsageAlert({ featureId: "logs", threshold: 80, thresholdType: "usage_percentage" }))
			.toMatchObject({ featureId: "logs", enabled: true })

		// keeps an explicit enabled over the default, either way
		expect.soft(decodeSpendLimit({ featureId: "logs", enabled: true }).enabled).toBe(true)
		expect
			.soft(
				decodeUsageAlert({
					featureId: "logs",
					enabled: false,
					threshold: 80,
					thresholdType: "usage_percentage",
				}).enabled,
			)
			.toBe(false)

		// The same classes are the `getCustomer` success schema, so the server
		// ENCODES them on the way out. A defaulted value has to survive that trip or
		// the web client would decode it back to the default rather than the truth.
		// round-trips through encoding with enabled present on the wire
		const controls = Schema.decodeSync(BillingControls)({
			spendLimits: [{ featureId: "logs", overageLimit: 250 }],
			usageAlerts: [{ featureId: "logs", threshold: 80, thresholdType: "usage_percentage" }],
		})
		expect.soft(Schema.encodeUnknownSync(BillingControls)(controls)).toEqual({
			spendLimits: [{ featureId: "logs", enabled: false, overageLimit: 250 }],
			usageAlerts: [
				{ featureId: "logs", enabled: true, threshold: 80, thresholdType: "usage_percentage" },
			],
		})
	})
})

// Each billing failure owns its public presentation, so the web needs no
// tag switch: `displayError(err).message` reads whatever the class declares.
// These assertions are the contract that makes deleting that switch safe.
describe("billing error presentation", () => {
	const context = { code: "autumn_code", upstreamStatus: 402 }

	it("shows the upstream decline reason verbatim — it is the only place that detail exists", () => {
		{
			const body = publicHttpErrorBody(
				new BillingPaymentRequiredError({ ...context, message: "Card declined" }),
			)
			expect.soft(body).toMatchObject({
				type: "payment_error",
				code: "billing_payment_required",
				message: "Card declined",
				retryable: false,
				recovery: "fix_request",
			})
		}
		{
			// never advises retrying a conflict, and redacts the upstream wording
			// Retrying a 409 can only produce another 409 — this was the copy shown to
			// customers whose subscription had already succeeded.
			const body = publicHttpErrorBody(
				new BillingConflictError({ ...context, upstreamStatus: 409, message: "already attached" }),
			)
			expect.soft(body.type).toBe("conflict_error")
			expect.soft(body.message).not.toContain("already attached")
			expect.soft(body.retryable).toBe(false)
			expect.soft(body.recovery).toBe("refresh")
		}
		{
			// marks throttling as the one retryable rejection
			const body = publicHttpErrorBody(
				new BillingRateLimitedError({ ...context, upstreamStatus: 429, message: "slow down" }),
			)
			expect.soft(body).toMatchObject({ type: "rate_limit_error", retryable: true, recovery: "retry" })
		}
		{
			// owns a credentials fault instead of blaming the customer or the upstream
			// A revoked key is our deployment fault: 5xx so it stays in error tracking,
			// and contact_support because no amount of retrying fixes it.
			const body = publicHttpErrorBody(
				new BillingNotConfiguredError({ message: "Autumn rejected our credentials (HTTP 401)" }),
			)
			expect.soft(body).toMatchObject({
				type: "api_error",
				code: "billing_not_configured",
				retryable: false,
				recovery: "contact_support",
			})
			expect.soft(body.message).not.toContain("Autumn")
		}
		{
			// keeps a dependency's wording out of a public 5xx
			const body = publicHttpErrorBody(new BillingUpstreamError({ message: "ECONNREFUSED 10.0.0.1" }))
			expect.soft(body.type).toBe("api_error")
			expect.soft(body.message).not.toContain("ECONNREFUSED")
			expect.soft(body.retryable).toBe(true)
		}
		{
			// passes an upstream request rejection through in the upstream's words
			const body = publicHttpErrorBody(
				new BillingRequestError({ ...context, upstreamStatus: 400, message: "Unknown plan id" }),
			)
			expect.soft(body).toMatchObject({ type: "invalid_request_error", message: "Unknown plan id" })
		}
	})
})

describe("billing profile contract", () => {
	const decodeProfile = Schema.decodeUnknownSync(BillingProfile)
	const decodeAddRequest = Schema.decodeUnknownSync(AddBillingTaxIdRequest)

	it("decodes an unlinked profile with nothing but the flag and an empty list", () => {
		{
			const profile = decodeProfile({ linked: false, taxIds: [] })
			expect.soft(profile.linked).toBe(false)
			expect.soft(profile.name).toBeUndefined()
			expect.soft(profile.taxIds).toEqual([])
		}
		{
			// keeps an unknown verification status and tax-id type as plain strings
			// Stripe owns both vocabularies; a new value must not fail the decode.
			const profile = decodeProfile({
				linked: true,
				name: "Acme",
				address: { country: "DE" },
				taxIds: [{ id: "txi", type: "xx_new", value: "1", verificationStatus: "brand_new" }],
			})
			expect.soft(profile.taxIds[0]?.type).toBe("xx_new")
			expect.soft(profile.taxIds[0]?.verificationStatus).toBe("brand_new")
		}

		// only accepts a Stripe tax-id type on the add request
		expect(decodeAddRequest({ type: "eu_vat", value: "DE123456789" }).type).toBe("eu_vat")
		expect(() => decodeAddRequest({ type: "not_a_type", value: "x" })).toThrow()
		expect(() => decodeAddRequest({ type: "eu_vat", value: "" })).toThrow()

		{
			// presents 'no Stripe customer yet' as a conflict with nothing for the caller to fix
			const body = publicHttpErrorBody(
				new BillingProfileUnavailableError({ message: "no stripe_id after create_in_stripe" }),
			)
			expect.soft(body.type).toBe("conflict_error")
			expect.soft(body.code).toBe("billing_profile_unavailable")
			expect.soft(body.message).not.toContain("stripe_id")
			expect.soft(body.retryable).toBe(false)
			expect.soft(body.recovery).toBe("none")
		}
	})
})

// The provider replaces the whole spend-limit list on write, so saving one
// feature's cap must carry every other feature's cap along with it.
describe("mergeSpendLimits", () => {
	const existing = Schema.decodeSync(Schema.Array(BillingSpendLimit))([
		{ featureId: "logs", enabled: true, limitType: "absolute", overageLimit: 100 },
		{ featureId: "traces", enabled: true, limitType: "absolute", overageLimit: 75 },
		{ featureId: "custom_feature", enabled: true, limitType: "absolute", overageLimit: 5 },
	])

	it("keeps other features' caps and replaces the edited one and removes only the cleared feature's cap", () => {
		{
			const merged = mergeSpendLimits(existing, [
				new UpdateBillingSpendLimit({
					featureId: "traces",
					enabled: true,
					limitType: "absolute",
					overageLimit: 300,
				}),
			])
			expect.soft(merged).toEqual([
				{ featureId: "logs", enabled: true, limitType: "absolute", overageLimit: 100 },
				{ featureId: "custom_feature", enabled: true, limitType: "absolute", overageLimit: 5 },
				{ featureId: "traces", enabled: true, limitType: "absolute", overageLimit: 300 },
			])
		}

		{
			const merged = mergeSpendLimits(existing, [
				new UpdateBillingSpendLimit({ featureId: "logs", enabled: false }),
			])
			expect.soft(merged).toEqual([
				{ featureId: "traces", enabled: true, limitType: "absolute", overageLimit: 75 },
				{ featureId: "custom_feature", enabled: true, limitType: "absolute", overageLimit: 5 },
				{ featureId: "logs", enabled: false },
			])
		}
	})
})
