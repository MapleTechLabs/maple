/**
 * What every evidence reader gets: the org, the moment it cancelled, and the
 * reads the review already made, so no reader repeats one.
 *
 * Times in evidence sections are whole days relative to `atMs`
 * (`…DaysBeforeCancel`, negative after it), so the model never does date math.
 */
import { trunc } from "@maple/math"
import type { OrgId } from "@maple/domain/http"
import { DAY_MS } from "./snapshot"
import { Number as Num, String as Str } from "effect"

export interface CancellationEvidenceInput {
	readonly orgId: OrgId
	/** Epoch ms the org decided to cancel. */
	readonly atMs: number
	/** Autumn's raw customer, read with `expand: ["invoices"]`. */
	readonly autumnCustomer: unknown
	readonly stripeCustomerId: string | null
	/** Maple's own org: where the customer's browser sessions and product events live, by `GroupId`. */
	readonly ownOrgId: OrgId | null
	/** The org's members from Clerk; null when Clerk could not be read. */
	readonly members: ReadonlyArray<{ readonly userId: string; readonly email: string }> | null
}

/**
 * Evidence ends here: the visit the org cancelled in can run past the
 * cancellation's timestamp, but what happened later is not why it left. A
 * review that runs late (a retry, a plan reviewed at expiry) must not read it.
 */
export const EVIDENCE_GRACE_MS = Num.multiply(Num.multiply(60, 60), 1000)

export const knownAtCancel = (atMs: number, ms: number): boolean => ms <= Num.sum(atMs, EVIDENCE_GRACE_MS)

/**
 * Whole days from `ms` to the cancellation, rounded toward it: the same day is
 * 0 on either side, a day after is -1.
 */
export const daysBeforeCancel = (atMs: number, ms: number): number => {
	const days = trunc(Num.divideUnsafe(Num.subtract(atMs, ms), DAY_MS))
	// `Math.trunc` of a same-day negative gap is -0; report it as 0.
	return days === 0 ? 0 : days
}

/**
 * Free text on its way to a third-party model: cut to `max` characters, with
 * addresses, URLs and long tokens (keys, hashes, ids) taken out. Cut before the
 * patterns run, so a huge input never costs more than a short one.
 */
export const redactText = (value: string, max: number): string => {
	const trimmed = Str.trim(value)
	// The cut can split an address or key: the word it cut into is dropped, never half-scrubbed.
	const cut =
		trimmed.length > Num.multiply(max, 2)
			? Str.replace(/\S*$/, "")(Str.slice(0, Num.multiply(max, 2))(trimmed))
			: trimmed
	return Str.slice(
		0,
		max,
	)(
		Str.replaceAll(
			/[A-Za-z0-9_-]{24,}/g,
			"[token]",
		)(
			Str.replaceAll(
				/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi,
				"[url]",
			)(Str.replaceAll(/[^\s@<>"']+@[^\s@<>"']+\.[a-z]{2,}/gi, "[email]")(cut)),
		),
	)
}
