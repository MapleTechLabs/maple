import * as PG from "@maple-dev/effect-orm/postgres"
import { OrgOnboardingState, type OrgOnboardingStateRow } from "@maple/db/tables"
import { OnboardingPersistenceError, OnboardingStateResponse } from "@maple/domain/http"
import type { OrgId } from "@maple/domain/http"
import { UserId } from "@maple/domain/http"
import { Number as Num, Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { ProductEventsService } from "@maple/backend/services/product-events/ProductEventsService"
import { AdConversionsService } from "@maple/backend/services/ad-conversions/AdConversionsService"
import { type FirstDataSeen, firstDataReceivedEvent } from "./first-data"

const decodeUserId = Schema.decodeUnknownOption(UserId)

const toPersistenceError = (error: unknown) =>
	new OnboardingPersistenceError({
		message: error instanceof Error ? error.message : `Onboarding persistence error: ${String(error)}`,
	})

export type OnboardingEmailField =
	| "welcomeEmailSentAt"
	| "connectNudgeEmailSentAt"
	| "stalledEmailSentAt"
	| "activationEmailSentAt"

interface OnboardingUpdateInput {
	role?: string
	demoDataRequested?: boolean
	markOnboardingComplete?: boolean
	markChecklistDismissed?: boolean
}

function rowToResponse(row: OrgOnboardingStateRow): OnboardingStateResponse {
	return new OnboardingStateResponse({
		role: row.role ?? null,
		demoDataRequested: row.demoDataRequested,
		onboardingCompletedAt: row.onboardingCompletedAt,
		checklistDismissedAt: row.checklistDismissedAt,
		firstDataReceivedAt: row.firstDataReceivedAt,
		rewardClaimedAt: row.rewardClaimedAt,
		rewardReservedAt: row.rewardReservedAt,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	})
}

const emailSentStamp = (field: OnboardingEmailField, now: number) => {
	switch (field) {
		case "welcomeEmailSentAt":
			return { welcomeEmailSentAt: now }
		case "connectNudgeEmailSentAt":
			return { connectNudgeEmailSentAt: now }
		case "stalledEmailSentAt":
			return { stalledEmailSentAt: now }
		case "activationEmailSentAt":
			return { activationEmailSentAt: now }
	}
}

export class OnboardingService extends Context.Service<OnboardingService>()(
	"@maple/backend/services/OnboardingService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const productEvents = yield* ProductEventsService
			const adConversions = yield* AdConversionsService
			const dbExecute = makeDbExecute(database, "OnboardingService", toPersistenceError)

			const findRow = (orgId: OrgId) =>
				dbExecute((db) =>
					db.run(
						PG.from(OrgOnboardingState)
							.select()
							.where(($) => [$.orgId.eq(orgId)])
							.limit(1),
					),
				).pipe(Effect.map((rows) => rows[0]))

			const ensureRow = Effect.fn("OnboardingService.ensureRow")(function* (
				orgId: OrgId,
				userId?: string,
				email?: string,
				opts?: { createdAt?: number },
			) {
				const existing = yield* findRow(orgId)
				if (existing != null) return existing

				const now = yield* Clock.currentTimeMillis
				yield* dbExecute((db) =>
					db.run(
						PG.insertInto(OrgOnboardingState)
							.values({
								orgId,
								userId: userId ?? null,
								email: email ?? null,
								demoDataRequested: false,
								createdAt: opts?.createdAt ?? now,
								updatedAt: now,
							})
							.onConflictDoNothing(),
					),
				)

				const row = yield* findRow(orgId)
				if (row == null) {
					return yield* new OnboardingPersistenceError({
						message: "Failed to create onboarding state row",
					})
				}
				return row
			})

			/** The row as it is, or `None`; never creates one. */
			const findState = Effect.fn("OnboardingService.findState")(function* (orgId: OrgId) {
				const row = yield* findRow(orgId)
				return Option.fromNullishOr(row)
			})

			const getState = Effect.fn("OnboardingService.getState")(function* (
				orgId: OrgId,
				userId?: string,
				email?: string,
			) {
				yield* Effect.annotateCurrentSpan("orgId", orgId)
				const row = yield* ensureRow(orgId, userId, email)
				return rowToResponse(row)
			})

			const updateState = Effect.fn("OnboardingService.updateState")(function* (
				orgId: OrgId,
				userId: string | undefined,
				email: string | undefined,
				input: OnboardingUpdateInput,
			) {
				yield* Effect.annotateCurrentSpan("orgId", orgId)
				yield* ensureRow(orgId, userId, email)

				const now = yield* Clock.currentTimeMillis
				yield* dbExecute((db) =>
					db.run(
						PG.update(OrgOnboardingState)
							.set({
								...(input.role != null ? { role: input.role } : undefined),
								...(input.demoDataRequested != null
									? {
											demoDataRequested: input.demoDataRequested,
										}
									: undefined),
								...(input.markOnboardingComplete
									? { onboardingCompletedAt: now }
									: undefined),
								...(input.markChecklistDismissed ? { checklistDismissedAt: now } : undefined),
								...(userId != null ? { userId } : undefined),
								...(email != null ? { email } : undefined),
								updatedAt: now,
							})
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)

				const row = yield* findRow(orgId)
				if (row == null) {
					return yield* new OnboardingPersistenceError({
						message: "Onboarding state row missing after update",
					})
				}
				return rowToResponse(row)
			})

			const stampFirstData = Effect.fn("OnboardingService.stampFirstData")(function* (
				orgId: OrgId,
				orgCreatedAt: Effect.Effect<number | null>,
				now: number,
			) {
				const stampExisting = dbExecute((db) =>
					db.run(
						PG.update(OrgOnboardingState)
							.set({ firstDataReceivedAt: now, updatedAt: now })
							.where(($) => [$.orgId.eq(orgId), $.firstDataReceivedAt.isNull()])
							.returning(($) => ({ id: $.orgId })),
					),
				).pipe(Effect.map((rows) => rows.length > 0))

				if (yield* stampExisting) return true
				if ((yield* findRow(orgId)) !== undefined) return false

				const createdAt = yield* orgCreatedAt
				if (createdAt === null) return false
				const inserted = yield* dbExecute((db) =>
					db.run(
						PG.insertInto(OrgOnboardingState)
							.values({
								orgId,
								demoDataRequested: false,
								firstDataReceivedAt: now,
								createdAt,
								updatedAt: now,
							})
							.onConflictDoNothing()
							.returning(($) => ({ id: $.orgId })),
					),
				)
				// Lost a race with another creator: stamp the row it made instead.
				return inserted.length > 0 ? true : yield* stampExisting
			})

			/**
			 * Stamp first-data time only if not already set. Returns true when newly stamped, and
			 * only then emits `first_data_received`, so the event fires at most once per org whoever
			 * stamps (`track` swallows a failed send; the stamp is not rolled back for it).
			 * A missing row is created with the org's real creation time (it dates the reward
			 * window); when `orgCreatedAt` yields null no row is created and nothing is stamped.
			 * `userId` is who to attribute the event to when the row names no one.
			 */
			const recordFirstDataReceived = Effect.fn("OnboardingService.recordFirstDataReceived")(function* (
				orgId: OrgId,
				orgCreatedAt: Effect.Effect<number | null>,
				firstData: FirstDataSeen,
				userId: string | null,
			) {
				const now = yield* Clock.currentTimeMillis
				const stamped = yield* stampFirstData(orgId, orgCreatedAt, now)
				if (!stamped) return false
				// The row names who set the org up; its `createdAt` can be a first visit, not the org's
				// creation, so the event is dated against the org itself.
				const row = yield* findRow(orgId)
				const orgCreatedAtMs = yield* orgCreatedAt
				const setUpBy = row?.userId ?? userId
				yield* productEvents.track(
					firstDataReceivedEvent({ orgId, userId: setUpBy, firstData, orgCreatedAtMs, nowMs: now }),
				)
				// The org's creator counts as activated for the Google Ads upload if an ad brought them.
				const adUser = decodeUserId(setUpBy)
				if (Option.isSome(adUser)) {
					yield* adConversions
						.recordActivation(adUser.value, now)
						.pipe(
							Effect.catchTag(
								"@maple/backend/ad-conversions/AdConversionPersistenceError",
								(error) =>
									Effect.logError("Ad activation conversion was not recorded").pipe(
										Effect.annotateLogs({ error: error.message }),
									),
							),
						)
				}
				return true
			})

			/**
			 * Take the reward claim lease: stamps `rewardReservedAt` if the reward is not
			 * claimed and no live reservation exists (a reservation older than `leaseMs`
			 * is a crashed attempt and may be taken over). Returns the reservation this call
			 * holds, or `None` when another holder has it.
			 */
			const reserveRewardClaim = Effect.fn("OnboardingService.reserveRewardClaim")(function* (
				orgId: OrgId,
				leaseMs: number,
			) {
				const now = yield* Clock.currentTimeMillis
				const result = yield* dbExecute((db) =>
					db.run(
						PG.update(OrgOnboardingState)
							.set({ rewardReservedAt: now, updatedAt: now })
							.where(($) => [
								$.orgId.eq(orgId),
								$.rewardClaimedAt.isNull(),
								PG.or(
									$.rewardReservedAt.isNull(),
									$.rewardReservedAt.lt(Num.subtract(now, leaseMs)),
								),
							])
							.returning(($) => ({ id: $.orgId })),
					),
				)
				return result.length > 0 ? Option.some(now) : Option.none<number>()
			})

			/** Applies `set` only while the org's lease is still the reservation the caller took. */
			const whileReserved = (orgId: OrgId, reservedAt: number, set: Partial<OrgOnboardingStateRow>) =>
				dbExecute((db) =>
					db.run(
						PG.update(OrgOnboardingState)
							.set(set)
							.where(($) => [$.orgId.eq(orgId), $.rewardReservedAt.eq(reservedAt)])
							.returning(($) => ({ id: $.orgId })),
					),
				).pipe(Effect.map((rows) => rows.length > 0))

			/**
			 * Billing confirmed the credit: the claim is final and the caller's lease is released.
			 * A lease that lapsed under the call still records the claim, but leaves the next
			 * holder's reservation alone.
			 */
			const finalizeRewardClaim = Effect.fn("OnboardingService.finalizeRewardClaim")(function* (
				orgId: OrgId,
				reservedAt: number,
			) {
				const now = yield* Clock.currentTimeMillis
				const held = yield* whileReserved(orgId, reservedAt, {
					rewardClaimedAt: now,
					rewardReservedAt: null,
					updatedAt: now,
				})
				if (held) return
				yield* dbExecute((db) =>
					db.run(
						PG.update(OrgOnboardingState)
							.set({ rewardClaimedAt: now, updatedAt: now })
							.where(($) => [$.orgId.eq(orgId), $.rewardClaimedAt.isNull()]),
					),
				)
			})

			/**
			 * Billing refused before anything was applied: give the lease back so the org can retry
			 * now. A lease another holder already took over is theirs, and stays.
			 */
			const releaseRewardClaim = Effect.fn("OnboardingService.releaseRewardClaim")(function* (
				orgId: OrgId,
				reservedAt: number,
			) {
				const now = yield* Clock.currentTimeMillis
				yield* whileReserved(orgId, reservedAt, { rewardReservedAt: null, updatedAt: now })
			})

			const markEmailSent = Effect.fn("OnboardingService.markEmailSent")(function* (
				orgId: OrgId,
				field: OnboardingEmailField,
			) {
				const now = yield* Clock.currentTimeMillis
				yield* dbExecute((db) =>
					db.run(
						PG.update(OrgOnboardingState)
							.set({ ...emailSentStamp(field, now), updatedAt: now })
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
			})

			const listAll = Effect.fn("OnboardingService.listAll")(function* () {
				return yield* dbExecute((db) => db.run(PG.from(OrgOnboardingState).select()))
			})

			/**
			 * Mark an org as already-onboarded so the activation email sequence never
			 * fires for it — used for orgs that predate the onboarding-emails feature.
			 * One-shot: the `onboardingCompletedAt IS NULL` guard means re-running is a
			 * no-op once an org has been suppressed.
			 */
			const suppressOnboardingEmails = Effect.fn("OnboardingService.suppressOnboardingEmails")(
				function* (orgId: OrgId) {
					const now = yield* Clock.currentTimeMillis
					yield* dbExecute((db) =>
						db.run(
							PG.update(OrgOnboardingState)
								.set({
									welcomeEmailSentAt: now,
									connectNudgeEmailSentAt: now,
									stalledEmailSentAt: now,
									activationEmailSentAt: now,
									onboardingCompletedAt: now,
									updatedAt: now,
								})
								.where(($) => [$.orgId.eq(orgId), $.onboardingCompletedAt.isNull()]),
						),
					)
				},
			)

			return {
				findState,
				getState,
				updateState,
				ensureRow,
				recordFirstDataReceived,
				reserveRewardClaim,
				finalizeRewardClaim,
				releaseRewardClaim,
				markEmailSent,
				suppressOnboardingEmails,
				listAll,
			}
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(AdConversionsService.layer))
}
