/**
 * Failures of the alerting ticks that are expected outcomes, not bugs. The tracer exports a span
 * failed entirely by one of them as `Ok`, so they stay off error tracking; each is still recorded
 * where its owner reads it (the destination's delivery row, the cost source's last error, an
 * integration's health).
 * Kept free of heavy imports: the alerting Worker loads it at startup.
 */
import { Predicate } from "effect"

/** `providerErrorCode` of a delivery the destination's own plan refused (Linear's issue cap). */
export const DELIVERY_USAGE_LIMIT_CODE = "usage_limit"

/** What AWS answers for an account that never turned Cost Explorer on. */
const COST_EXPLORER_NOT_ENABLED = "User not enabled for cost explorer access"

const tagOf = (value: unknown): string | undefined =>
	Predicate.hasProperty(value, "_tag") && typeof value._tag === "string" ? value._tag : undefined

/** Whether `value` carries `key` set to `expected`. */
const hasField = (value: unknown, key: string, expected: string): boolean =>
	Predicate.hasProperty(value, key) && value[key] === expected

const numberField = (value: unknown, key: string): number | undefined =>
	Predicate.hasProperty(value, key) && typeof value[key] === "number" ? value[key] : undefined

/** A vendor's outage or throttling. An answer we could not decode (`invalid_response`) may be our bug. */
const isVendorOutage = (value: unknown): boolean =>
	hasField(value, "kind", "upstream") ||
	hasField(value, "kind", "timeout") ||
	hasField(value, "kind", "rate_limited")

/** Any classified refusal or outage except an undecodable answer. */
const isVendorRefusal = (value: unknown): boolean =>
	Predicate.hasProperty(value, "kind") &&
	typeof value.kind === "string" &&
	value.kind !== "invalid_response"

// BOUNDARY: the tracer hands over a cause's raw failure values.
export const isAnticipatedAlertingFailure = (error: unknown): boolean => {
	switch (tagOf(error)) {
		// Another tick re-claimed the rule and owns the rest of it.
		case "@maple/alerts/AlertRuleClaimLostError":
			return true
		// The destination refused our credentials or is gone: only its owner can fix it.
		case "@maple/http/errors/AlertDeliveryAuthError":
		case "@maple/http/errors/AlertDeliveryTargetMissingError":
			return true
		// The customer's destination plan is full: only they can clear it.
		case "@maple/http/errors/AlertDeliveryRejectedError":
			return hasField(error, "providerErrorCode", DELIVERY_USAGE_LIMIT_CODE)
		// The destination answered with its own server error; the queue retries it.
		case "@maple/http/errors/AlertDeliveryError":
			return (numberField(error, "providerStatus") ?? 0) >= 500
		// A provider pushing back, or a customer's account not set up for cost or needing a reconnect:
		// the source backs off and the Cost page says so. Other `auth` failures may be Maple's own.
		case "@maple/backend/cost/CostProviderError":
		case "@maple/backend/cost/CostSyncFailedError":
			return (
				hasField(error, "reason", "rate_limited") ||
				hasField(error, "reason", "not_ready") ||
				(Predicate.hasProperty(error, "reconnect") && error.reconnect === true)
			)
		case "@maple/backend/cost/PlanetScaleCostReadError":
			return hasField(error, "reason", "rate_limited") || hasField(error, "kind", "reconnect")
		// The AWS client's own span for that refusal. Any other denial may be Maple's role.
		case "AccessDeniedException":
			return hasField(error, "message", COST_EXPLORER_NOT_ENABLED)
		// Integration polls record a vendor's outage as the connection's health and retry next tick.
		case "@maple/http/errors/IntegrationsUpstreamError": {
			const cause = Predicate.hasProperty(error, "cause") ? error.cause : undefined
			return tagOf(cause) === "@maple/backend/integrations/VendorHttpError" && isVendorOutage(cause)
		}
		case "@maple/backend/integrations/SearchConsoleApiError":
			return isVendorOutage(error)
		case "@maple/supabase/SupabaseApiError":
		case "@maple/backend/integrations/RailwayApiError":
			return isVendorRefusal(error)
		default:
			return false
	}
}
