import {
	SecurityAuditCreditsUsedUpError,
	SecurityAuditNotInPlanError,
	SecurityAuditRunInProgressError,
	SecurityAuditSpendLimitReachedError,
} from "@maple/domain/http"
import { IsoDateTimeString } from "@maple/primitives"
import { SecurityAuditTargetId } from "@maple/domain/security-audit"
import { Schema } from "effect"
import { expect, it } from "vitest"
import { toStartFailure } from "./api"

it("toStartFailure", () => {
	{
		// points a plan without AI credits at billing, or at bringing an OpenRouter key
		const failure = toStartFailure(
			new SecurityAuditNotInPlanError({ message: "This plan has no AI credits." }),
		)
		expect
			.soft([failure.code, failure.message])
			.toEqual([
				"security_audit_not_in_plan",
				"This plan has no AI credits. Change the plan under Settings, Billing, or add an OpenRouter key under Settings, AI.",
			])
	}
	{
		// says when used-up AI credits reset, and that more can be added
		const failure = toStartFailure(
			new SecurityAuditCreditsUsedUpError({
				message:
					"This organization has used all of its AI credits for this billing period. An admin can add more under Settings > Billing.",
				resetsAt: Schema.decodeSync(IsoDateTimeString)("2026-11-07T09:00:00.000Z"),
			}),
		)
		expect
			.soft([failure.code, failure.message])
			.toEqual([
				"security_audit_credits_used_up",
				"This organization has used all of its AI credits for this billing period. An admin can add more under Settings > Billing. They reset on November 7, 2026.",
			])
	}
	{
		// says when a reached AI spending cap resets, without suggesting more credits
		const failure = toStartFailure(
			new SecurityAuditCreditsUsedUpError({
				message:
					"This organization has reached its AI spending cap for this billing period. An admin can raise it under Settings > Billing.",
				resetsAt: Schema.decodeSync(IsoDateTimeString)("2026-11-07T09:00:00.000Z"),
				capReached: true,
			}),
		)
		expect
			.soft([failure.code, failure.message])
			.toEqual([
				"security_audit_credits_used_up",
				"This organization has reached its AI spending cap for this billing period. An admin can raise it under Settings > Billing. It resets on November 7, 2026.",
			])
	}
	{
		// says when a reached spend limit resets, and that an admin can raise it
		const failure = toStartFailure(
			new SecurityAuditSpendLimitReachedError({
				message: "This organization has spent its $100 monthly security audit limit.",
				limitUsd: 100,
				spentUsd: 100.4,
				resetsAt: Schema.decodeSync(IsoDateTimeString)("2026-11-01T00:00:00.000Z"),
			}),
		)
		expect
			.soft([failure.code, failure.message])
			.toEqual([
				"security_audit_spend_limit_reached",
				"This organization has spent its $100 monthly security audit limit. It resets on November 1, 2026, or an admin can raise it under Spend & models.",
			])
	}
	{
		// leaves every other refusal in the server's words
		const failure = toStartFailure(
			new SecurityAuditRunInProgressError({
				message: "This target already has an audit in progress.",
				targetId: Schema.decodeSync(SecurityAuditTargetId)(crypto.randomUUID()),
			}),
		)
		expect.soft(failure.message).toBe("This target already has an audit in progress.")
	}
})
