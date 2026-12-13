/**
 * The cancellation review: one cancelled subscription in, one report out, to
 * Slack, Hazel or both.
 *
 * Gathers what the org's own usage looks like around the cancellation, reads it
 * with fixed rules, and posts the result to Maple's own workspaces. Every source
 * but Autumn is optional: a section that cannot be read is `null` in the
 * snapshot and named in the report, because a report missing its visit numbers
 * is worth more than no report.
 *
 * It runs on the `cancellation-reviews` queue, off the Autumn webhook's request.
 * A `CancellationReviewError` is retried there with backoff; the claim row keeps
 * a retry, or a second delivery of the webhook, from posting twice.
 */
import { ownBillingCustomer } from "@maple/backend/services/billing/billing-customer"
import * as PG from "@maple-dev/effect-orm/postgres"
import { CancellationReviews } from "@maple/db/tables"
import { isActivePlanSubscription, isPlanSubscription } from "@maple/domain/billing"
import { OrgId } from "@maple/domain/http"
import { Number as Num, Cause, Clock, Context, Effect, Layer, Option, Schema, Array as Arr } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { FetchHttpClient } from "effect/http"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { AuditLogService } from "@maple/backend/services/audit/AuditLogService"
import { ensureOk, subscriptionsOf } from "@maple/backend/services/billing/autumn-client"
import { AutumnClient } from "@maple/backend/services/billing/autumn-http"
import { StripeClient } from "@maple/backend/services/billing/stripe-http"
import { IntegrationInventoryService } from "@maple/backend/services/integrations/IntegrationInventoryService"
import { DailySpendService } from "@maple/backend/services/billing/DailySpendService"
import { OnboardingService } from "@maple/backend/services/org/OnboardingService"
import { OrganizationRegionService } from "@maple/backend/services/org/OrganizationRegionService"
import { OrganizationService } from "@maple/backend/services/org/OrganizationService"
import { OrgIngestKeysService } from "@maple/backend/services/org/OrgIngestKeysService"
import { OrgMembersService } from "@maple/backend/services/org/OrgMembersService"
import type { PlanCancellation } from "@maple/backend/services/product-events/autumn-events"
import { SupportSlackClient } from "@maple/backend/services/support/SupportSlackClient"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { CancellationReader } from "./CancellationReader"
import { CancellationAppEvidenceReader } from "./evidence-app"
import { CancellationBillingEvidenceReader } from "./evidence-billing"
import { CancellationCompanyEvidenceReader } from "./evidence-company"
import { CancellationTelemetryEvidenceReader } from "./evidence-telemetry"
import { CancellationDestinations } from "./review-destinations"
import { CancellationReportBuilder } from "./build-report"

/** A cancellation as the webhook read it, for an org id this instance could have issued. */
export interface CancellationToReview extends Omit<PlanCancellation, "orgId"> {
	readonly orgId: OrgId
	/** Epoch ms the delivery arrived; stands in for a cancellation time Autumn did not send. */
	readonly receivedAt: number
}

/**
 * How long an unposted review belongs to the delivery that claimed it: past the
 * longest a review can run (evidence, then the model), so a second delivery
 * waits rather than posting beside it.
 */
const CLAIM_LEASE_MS = Num.multiply(Num.multiply(5, 60), 1000)

/** One destination's post, after which the report is out there. */
const POST_TIMEOUT = "30 seconds"

/** A failure worth another delivery: Clerk, Autumn, Postgres, Slack or Hazel did not answer. */
export class CancellationReviewError extends Schema.TaggedError<CancellationReviewError>()(
	"@maple/backend/cancellation-review/CancellationReviewError",
	{
		message: Schema.String,
		step: Schema.Literals(["region", "billing", "claim", "post"]),
		cause: Schema.optionalKey(Schema.Defect()),
	},
) {}

export type CancellationReviewOutcome =
	| "posted"
	/** This subscription's cancellation was already reported. */
	| "duplicate"
	/**
	 * Every destination refused the post for a reason no retry fixes (bot not in the channel, bad
	 * channel id).
	 */
	| "refused"
	/** The org lives on another region's instance, which reports it. */
	| "other_region"
	/** Clerk no longer has the org, so no region can report it and a retry never will. */
	| "org_deleted"
	/** An add-on going away is not the org leaving. */
	| "not_a_plan"
	/** The plan ended but the org still holds an active one: a switch or a resubscription. */
	| "still_subscribed"
	/** Neither a Slack channel and bot token nor a Hazel channel Maple's org can post to. */
	| "not_configured"

export interface CancellationReviewServiceApi {
	readonly review: (
		cancellation: CancellationToReview,
	) => Effect.Effect<CancellationReviewOutcome, CancellationReviewError>
}

/** The upstream's own words, so the log says why and not only where. */
const failedAt =
	(step: CancellationReviewError["step"], message: string) =>
	(cause: unknown): CancellationReviewError =>
		new CancellationReviewError({
			message: `${message}: ${cause instanceof Error ? cause.message : String(cause)}`,
			step,
			cause,
		})

export class CancellationReviewService extends Context.Service<
	CancellationReviewService,
	CancellationReviewServiceApi
>()("@maple/backend/cancellation-review/CancellationReviewService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const regions = yield* OrganizationRegionService
		const random = yield* SecureRandom.SecureRandom
		const autumn = yield* AutumnClient

		const { findDestinations } = yield* CancellationDestinations.make
		const buildReport = yield* CancellationReportBuilder.make

		/**
		 * The row that makes this subscription's review happen once. Autumn may
		 * send no start; the cancellation's own timestamp then names it, which a
		 * scheduled cancellation and its later expiry still share.
		 */
		const claim = (job: CancellationToReview, nowMs: number) =>
			database
				.execute((db) =>
					Effect.gen(function* () {
						const subscriptionStartedAt = job.startedAt ?? job.canceledAt ?? 0
						const id = yield* random.uuidV4()
						const inserted = yield* db.run(
							PG.insertInto(CancellationReviews)
								.values({
									id,
									orgId: job.orgId,
									planId: job.planId,
									subscriptionStartedAt,
									canceledAt: job.canceledAt,
									createdAt: nowMs,
									updatedAt: nowMs,
								})
								.onConflictDoNothing()
								.returning("id"),
						)
						if (inserted[0] !== undefined)
							return { id: inserted[0].id, state: "claimed" as const }
						const [existing] = yield* db.run(
							PG.from(CancellationReviews)
								.select("id", "postedAt", "canceledAt", "updatedAt")
								.where(($) => [
									$.orgId.eq(job.orgId),
									$.planId.eq(job.planId),
									$.subscriptionStartedAt.eq(subscriptionStartedAt),
								])
								.limit(1),
						)
						if (existing === undefined) return { id: "", state: "busy" as const }
						// Cancelled, kept after all, then cancelled again: a new decision on
						// the same subscription, and the one that counts.
						const cancelledAgain =
							job.phase === "scheduled" &&
							job.canceledAt !== null &&
							existing.canceledAt !== null &&
							job.canceledAt > existing.canceledAt
						if (existing.postedAt !== null && !cancelledAgain) {
							return { id: existing.id, state: "posted" as const }
						}
						// Unposted and recently touched: another delivery is on it.
						if (
							existing.postedAt === null &&
							Num.subtract(nowMs, existing.updatedAt) < CLAIM_LEASE_MS
						) {
							return { id: existing.id, state: "busy" as const }
						}
						// Take it over, unless another delivery took it between the read and here.
						const taken = yield* db.run(
							PG.update(CancellationReviews)
								.set({ postedAt: null, updatedAt: nowMs })
								.where(($) => [$.id.eq(existing.id), $.updatedAt.eq(existing.updatedAt)])
								.returning("id"),
						)
						return {
							id: existing.id,
							state: taken.length === 0 ? ("busy" as const) : ("claimed" as const),
						}
					}),
				)
				.pipe(Effect.mapError(failedAt("claim", "Could not claim the cancellation review")))

		/**
		 * Hands an unposted review back, so the next attempt takes it over at once;
		 * only while this delivery still holds it (`claimedAt`), never one another
		 * delivery took over after its lease.
		 */
		const releaseClaim = (id: string, claimedAt: number) =>
			database
				.execute((db) =>
					db.run(
						PG.update(CancellationReviews)
							.set({ updatedAt: 0 })
							.where(($) => [$.id.eq(id), $.postedAt.isNull(), $.updatedAt.eq(claimedAt)]),
					),
				)
				.pipe(Effect.ignore)

		const review: CancellationReviewServiceApi["review"] = Effect.fn("CancellationReviewService.review")(
			function* (job) {
				const { orgId } = job
				yield* Effect.annotateCurrentSpan({
					orgId,
					"maple.cancellation.plan_id": job.planId,
					"maple.cancellation.phase": job.phase,
				})
				const outcome = (value: CancellationReviewOutcome) =>
					Effect.annotateCurrentSpan({ "maple.cancellation.outcome": value }).pipe(Effect.as(value))

				const destinations = yield* findDestinations.pipe(
					Effect.mapError(failedAt("post", "Could not look up Maple's Hazel workspace")),
				)
				const [primary, ...secondary] = destinations
				if (primary === undefined) return yield* outcome("not_configured")

				// Every region's instance receives the webhook and exactly one may report,
				// so an unanswered region lookup waits for the next delivery.
				const home = yield* regions.servedHere(orgId)
				if (home === "unknown") {
					return yield* new CancellationReviewError({
						message: "Could not tell which region the org lives in",
						step: "region",
					})
				}
				if (home === "deleted") return yield* outcome("org_deleted")
				if (home === "elsewhere") return yield* outcome("other_region")

				// The one required read: it says whether this plan is the org's plan at all.
				const response = yield* autumn
					.getOrCreateCustomer(ownBillingCustomer(orgId), { expand: ["invoices"] })
					.pipe(
						Effect.flatMap(ensureOk),
						Effect.mapError(failedAt("billing", "Could not read the Autumn customer")),
					)
				// Read off the raw response, as the plan gate does: a strict decode that
				// failed would wave every add-on and plan switch through as a cancellation.
				const subscriptions = subscriptionsOf(response)
				const subscription = Arr.findFirst(subscriptions, (sub) => sub.planId === job.planId)
				if (Option.isSome(subscription) && !isPlanSubscription(subscription.value)) {
					return yield* outcome("not_a_plan")
				}
				// An ended plan while the org holds an active one is a switch or a
				// resubscription, not a departure. Asked of Autumn rather than read off the
				// webhook, whose payload cannot tell a replacement plan from an add-on.
				if (job.phase === "ended" && Arr.some(subscriptions, isActivePlanSubscription)) {
					return yield* outcome("still_subscribed")
				}

				const nowMs = yield* Clock.currentTimeMillis
				const claimed = yield* claim(job, nowMs)
				if (claimed.state === "posted") return yield* outcome("duplicate")
				if (claimed.state === "busy") {
					return yield* new CancellationReviewError({
						message: "Another delivery is already reviewing this cancellation",
						step: "claim",
					})
				}

				const { report, unreadSources } = yield* buildReport(job, response, nowMs)
				const { snapshot, reason, modelRead } = report
				// The first destination decides whether the review is retried. The rest post once it
				// has settled and are never retried: the retry would post the first one again.
				const delivered = yield* primary.post(report).pipe(
					Effect.timeout(POST_TIMEOUT),
					// A refused or failed post: the retry is this delivery's own and need not wait
					// out its lease. A timed-out one may still land, so the lease keeps the retry
					// from posting it twice right away.
					Effect.tapError((error) =>
						Cause.isTimeoutError(error) ? Effect.void : releaseClaim(claimed.id, nowMs),
					),
					Effect.mapError(
						failedAt("post", `Could not post the cancellation report to ${primary.name}`),
					),
				)
				yield* Effect.annotateCurrentSpan(primary.postedAttribute, delivered)
				const alsoDelivered = yield* Effect.forEach(secondary, (destination) =>
					destination.post(report).pipe(
						Effect.timeout(POST_TIMEOUT),
						Effect.catchCause((cause) =>
							Cause.hasInterruptsOnly(cause)
								? Effect.interrupt
								: Effect.logError(
										`Could not post the cancellation report to ${destination.name}; it is not retried`,
									).pipe(
										Effect.annotateLogs({ error: summarizeCause(cause) }),
										Effect.as(false),
									),
						),
						Effect.tap((posted) =>
							Effect.annotateCurrentSpan(destination.postedAttribute, posted),
						),
					),
				)
				if (!delivered && !alsoDelivered.includes(true)) return yield* outcome("refused")

				yield* database
					.execute((db) =>
						db.run(
							PG.update(CancellationReviews)
								.set({
									snapshotJson: snapshot,
									ruleReason: reason,
									modelRead,
									canceledAt: job.canceledAt,
									postedAt: nowMs,
									updatedAt: nowMs,
								})
								.where(($) => [$.id.eq(claimed.id)]),
						),
					)
					.pipe(
						// The report is out. Failing here would redeliver the job and post it again.
						Effect.catchCause((cause) =>
							Effect.logError("cancellation review was posted but not recorded").pipe(
								Effect.annotateLogs({ reviewId: claimed.id, error: summarizeCause(cause) }),
							),
						),
					)

				yield* Effect.annotateCurrentSpan({
					"maple.cancellation.reason": reason,
					"maple.cancellation.model_verdict": modelRead?.verdict ?? "none",
					"maple.cancellation.model_findings": modelRead?.findings.length ?? 0,
					// A report can go out missing sections; this is how that shows on the span.

					"maple.cancellation.unread_sources": unreadSources,
				})
				return yield* outcome("posted")
			},
			// Every log line from one review names the org it is about.
			(effect, job) => Effect.annotateLogs(effect, { orgId: job.orgId, planId: job.planId }),
		)

		return { review } satisfies CancellationReviewServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				SecureRandom.layerWebCrypto,
				OrganizationRegionService.layer,
				OrganizationService.layer,
				OrgMembersService.layer,
				OnboardingService.layer,
				DailySpendService.layer,
				WarehouseQueryService.layer,
				OrgIngestKeysService.layer,
				AutumnClient.layer,
				SupportSlackClient.layer,
				FetchHttpClient.layer,
				IntegrationInventoryService.layer,
				AuditLogService.layer,
				StripeClient.layer,
				CancellationReader.layer,
				CancellationCompanyEvidenceReader.layer,
				CancellationBillingEvidenceReader.layer,
				CancellationAppEvidenceReader.layer,
				CancellationTelemetryEvidenceReader.layer,
			),
		),
	)
}
