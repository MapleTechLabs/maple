import { AlertDeliveryRejectedError } from "@maple/domain/http"
import { Number as Num, Effect, Array as Arr } from "effect"
import { buildAlertEmailContent } from "../../alert-email"
import { makeDeliveryError } from "../runTransport"
import type { EffectTransport, EffectTransportDeps, RenderInput, SecretConfigOf } from "../Transport"

type Config = SecretConfigOf<"email">

/**
 * The one non-HTTP provider: it fans out over the destination's workspace
 * members through the platform email channel.
 *
 * Custom notification templates are deliberately not consulted — HTML email
 * cannot safely render arbitrary user Markdown — so email always uses the
 * built-in format.
 *
 * No idempotency: the Cloudflare email binding takes no dedup key. In the alert delivery worker the
 * send ledger stops a resend after a stalled success write, unless the ledger write was lost.
 */
export const emailTransport: EffectTransport<Config> = {
	kind: "effect",
	type: "email",
	peerService: "email",
	providerLabel: "Email",
	send: (input: RenderInput<Config>, deps: EffectTransportDeps) =>
		Effect.flatMap(
			buildAlertEmailContent(input.context, input.linkUrl, deps.brand),
			({ subject, html }) => emailMembers(input.config.members, subject, html, deps.sendEmail),
		),
}

/**
 * One email to each of the destination's members. Nobody reached fails retryable unless every
 * rejection is permanent; some reached is terminal success so a retry never re-emails them.
 */
export const emailMembers = (
	members: ReadonlyArray<{ readonly email: string }>,
	subject: string,
	html: string,
	sendEmail: EffectTransportDeps["sendEmail"],
) =>
	Effect.gen(function* () {
		const outcomes = yield* Effect.forEach(members, (member) =>
			sendEmail(member.email, subject, html).pipe(
				Effect.match({
					onSuccess: () => ({ member, error: null as string | null, retryable: true }),
					onFailure: (error) => ({
						member,
						error: error.message,
						retryable: error.error.retryable,
					}),
				}),
			),
		)
		const failures = Arr.filter(outcomes, (outcome) => outcome.error != null)
		const count = members.length

		const [firstFailure] = failures
		if (firstFailure !== undefined && failures.length === count) {
			const message = `Email delivery failed for all ${count} member${count === 1 ? "" : "s"}: ${firstFailure.error}`
			if (Arr.every(failures, (failure) => !failure.retryable)) {
				return yield* new AlertDeliveryRejectedError({ message, destinationType: "email" })
			}
			// Nobody received it and at least one failure was transient, so it is safe to retry.
			return yield* makeDeliveryError(message, "email")
		}

		if (firstFailure !== undefined) {
			// Partial success is TERMINAL: there is no per-member attempt state,
			// so retrying would re-email the members who already received it.
			// Report success and surface the failures.
			yield* Effect.annotateCurrentSpan({ "maple.delivery.degraded": true })
			yield* Effect.logWarning("Alert email delivered to a subset of members").pipe(
				Effect.annotateLogs({
					failedCount: failures.length,
					memberCount: count,
					firstError: firstFailure.error,
				}),
			)
			return {
				providerMessage: `Emailed ${Num.subtract(count, failures.length)} of ${count} members; failed: ${Arr.join(
					Arr.map(failures, (failure) => `${failure.member.email} (${failure.error})`),
					", ",
				)}`,
				providerReference: null,
				responseCode: null,
			}
		}

		return {
			providerMessage: `Emailed ${count} member${count === 1 ? "" : "s"}`,
			providerReference: null,
			responseCode: null,
		}
	})
