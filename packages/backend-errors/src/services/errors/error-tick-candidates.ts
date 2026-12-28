import * as PG from "@maple-dev/effect-orm/postgres"
import { ErrorFingerprintCandidates, ErrorIssues, type ErrorFingerprintCandidateRow } from "@maple/db/tables"
import type { MapleDbError } from "@maple/db/client"
import { MAX_TRACKED_VERSIONS, mergeVersions } from "./issue-versions"
import {
	chunks,
	inChunks,
	type ErrorTickScanRow,
	type ErrorTickTransaction,
	type PersistErrorTickWindowInput,
} from "./error-tick-types"
import { Array as Arr, Context, Effect, Number as Num, Order, Schema } from "effect"

/**
 * Occurrences a brand-new fingerprint must accumulate before it becomes an
 * Issue once the org's early-promotion budget is spent. Below this it waits in
 * `error_fingerprint_candidates`.
 *
 * The gap this closes: a fingerprint used to become a durable row plus a
 * first-seen notification on its very first occurrence with no limit, so one
 * unapplied migration minted 2,531 issues in three days.
 */
export const PROMOTION_MIN_OCCURRENCES = 3

/**
 * Error issues an org may open in a rolling day before new fingerprints have
 * to clear PROMOTION_MIN_OCCURRENCES. Under it a fingerprint becomes an issue
 * on its first occurrence, so a quiet org (and every trial org throwing its
 * first error) sees it within a tick. A storm spends the budget in one window
 * and everything after it waits for the threshold, which bounds the noise to
 * this many one-off issues a day.
 */
export class EarlyPromotionsPerDay extends Context.Reference<number>(
	"@maple/backend/services/errors/EarlyPromotionsPerDay",
	{ defaultValue: () => 10 },
) {}

/** The deployment environment of Maple's own pull request previews. */
const MAPLE_PREVIEW_ENV = /^pr-\d+$/

/**
 * Whether every occurrence came from one of Maple's own previews. They report to its production org,
 * where one broken pull request opened dozens of issues. An unknown environment does not count.
 */
export const seenOnlyInPreviews = ({ environmentObservations = [] }: ErrorTickScanRow): boolean =>
	Arr.isReadonlyArrayNonEmpty(environmentObservations) &&
	Arr.every(environmentObservations, ({ deploymentEnv }) => MAPLE_PREVIEW_ENV.test(deploymentEnv))

const EARLY_PROMOTION_WINDOW_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)

/** A jsonb build set, as the `least`/`greatest`-style SET expressions below return it. */
const VersionListJson = PG.jsonb(Schema.Array(Schema.String))

/**
 * The below-threshold candidates that the org's early-promotion budget lets
 * through this window, oldest first. The budget is what is left of
 * `earlyPromotionsPerDay` after the error issues the org opened in the last
 * day and the ones `alsoOpening` in this window. Only read when something is
 * waiting, so a steady-state window costs no extra statement.
 */
export const earlyPromotions = (
	tx: ErrorTickTransaction,
	input: PersistErrorTickWindowInput,
	alsoOpening: number,
	waiting: ReadonlyArray<ErrorFingerprintCandidateRow>,
): Effect.Effect<ReadonlyArray<ErrorFingerprintCandidateRow>, MapleDbError> =>
	Effect.gen(function* () {
		if (waiting.length === 0) return []
		const [opened] = yield* tx.run(
			PG.from(ErrorIssues)
				.select(() => ({ count: PG.count() }))
				.where(($) => [
					$.orgId.eq(input.orgId),
					$.kind.eq("error"),
					$.createdAt.gte(Num.subtract(input.windowEndMs, EARLY_PROMOTION_WINDOW_MS)),
				]),
		)
		const budget = Num.subtract(
			Num.subtract(input.earlyPromotionsPerDay, Number(opened?.count ?? 0)),
			alsoOpening,
		)
		if (budget <= 0) return []
		return Arr.take(
			Arr.sort(
				waiting,
				Order.mapInput(Order.Number, (row: ErrorFingerprintCandidateRow) => row.firstSeenAt),
			),
			budget,
		)
	})

/**
 * Accumulate not-yet-promoted fingerprints and return the ones that have now
 * earned an Issue, carrying their ACCUMULATED totals rather than this window's.
 * A row only Maple's previews saw is counted but not promoted in this window.
 *
 * Promotion deletes the candidate row, so a fingerprint is counted once: the
 * Issue takes over from here and the next occurrence lands on it directly.
 */
export const promoteCandidates = (
	tx: ErrorTickTransaction,
	input: PersistErrorTickWindowInput,
	unknownRows: ReadonlyArray<ErrorTickScanRow>,
	windowEnd: number,
): Effect.Effect<ReadonlyArray<ErrorTickScanRow>, MapleDbError> =>
	Effect.gen(function* () {
		if (unknownRows.length === 0) return []

		const upserted = yield* inChunks(unknownRows, (chunk) =>
			tx.run(
				PG.insertInto(ErrorFingerprintCandidates)
					.values(
						Arr.map(chunk, (row) => ({
							orgId: input.orgId,
							fingerprintHash: row.fingerprintHash,
							serviceName: row.serviceName,
							exceptionType: row.exceptionType,
							exceptionMessage: row.exceptionMessage,
							errorLabel: row.errorLabel,
							topFrame: row.topFrame,
							serviceVersionsJson: mergeVersions([], row.serviceVersions),
							occurrenceCount: row.count,
							firstSeenAt: row.firstSeenMs,
							lastSeenAt: row.lastSeenMs,
							updatedAt: windowEnd,
						})),
					)
					.onConflictDoUpdate({
						target: ["orgId", "fingerprintHash"],
						set: ($, excluded) => ({
							serviceName: excluded.serviceName,
							exceptionType: excluded.exceptionType,
							exceptionMessage: excluded.exceptionMessage,
							errorLabel: excluded.errorLabel,
							topFrame: excluded.topFrame,
							// Union rather than overwrite: a candidate accumulates across ticks and
							// the builds it was seen from seed the issue it is promoted into. The
							// cap mirrors MAX_TRACKED_VERSIONS; which build is dropped past it is
							// unordered, which is fine for a row that lives at most a day.
							serviceVersionsJson: PG.sql(VersionListJson)`(
					select coalesce(jsonb_agg(version), '[]'::jsonb)
					from (
						select distinct value as version
						from jsonb_array_elements(
							${$.serviceVersionsJson} || ${excluded.serviceVersionsJson}
						)
						limit ${MAX_TRACKED_VERSIONS}
					) as versions
				)`,
							occurrenceCount: $.occurrenceCount.add(excluded.occurrenceCount),
							firstSeenAt: PG.least($.firstSeenAt, excluded.firstSeenAt),
							lastSeenAt: PG.greatest($.lastSeenAt, excluded.lastSeenAt),
							updatedAt: excluded.updatedAt,
						}),
					})
					.returning(),
			),
		)

		const held = new Set(
			input.holdPreviewErrors
				? Arr.map(Arr.filter(unknownRows, seenOnlyInPreviews), (row) => row.fingerprintHash)
				: [],
		)
		yield* Effect.annotateCurrentSpan("maple.errors.preview_fingerprints_held", held.size)
		const promotable = Arr.filter(upserted, (row) => !held.has(row.fingerprintHash))
		const earned = Arr.filter(promotable, (row) => row.occurrenceCount >= PROMOTION_MIN_OCCURRENCES)
		const waiting = Arr.filter(promotable, (row) => row.occurrenceCount < PROMOTION_MIN_OCCURRENCES)
		const early = yield* earlyPromotions(tx, input, earned.length, waiting)
		const ready = [...earned, ...early]
		if (ready.length === 0) return []

		yield* Effect.forEach(
			chunks(ready),
			(chunk) =>
				tx.run(
					PG.deleteFrom(ErrorFingerprintCandidates).where(($) => [
						$.orgId.eq(input.orgId),
						$.fingerprintHash.in_(...Arr.map(chunk, (row) => row.fingerprintHash)),
					]),
				),
			{ discard: true },
		)

		return Arr.map(ready, (row) => ({
			fingerprintHash: row.fingerprintHash,
			serviceName: row.serviceName,
			exceptionType: row.exceptionType,
			exceptionMessage: row.exceptionMessage,
			errorLabel: row.errorLabel,
			topFrame: row.topFrame,
			serviceVersions: row.serviceVersionsJson,
			count: row.occurrenceCount,
			firstSeenMs: row.firstSeenAt,
			lastSeenMs: row.lastSeenAt,
		}))
	})
