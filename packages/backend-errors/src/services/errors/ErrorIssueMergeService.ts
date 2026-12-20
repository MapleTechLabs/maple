import * as PG from "@maple-dev/effect-orm/postgres"
import {
	ErrorIssueEvents,
	ErrorIssueFingerprints,
	ErrorIssues,
	ErrorTickStates,
	type ErrorIssueRow,
} from "@maple/db/tables"
import {
	type ActorId,
	type ErrorIssueDocument,
	type ErrorIssueId,
	ErrorIssueNotFoundError,
	type ErrorPersistenceError,
	ErrorValidationError,
	MAX_ISSUE_MERGE_SOURCES,
	type OrgId,
} from "@maple/domain/http"
import { Number as Num, Clock, Context, Effect, Layer, Option, Array as Arr } from "effect"
import type { MapleDb } from "@maple/db/client"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { ErrorIssueWorkflowService } from "./ErrorIssueWorkflowService"
import { makeErrorDatabaseExecute } from "./error-persistence"
import { foldIssues } from "./issue-fold"
import { pinGroupingKeys } from "./grouping-keys"

type MergeError = ErrorPersistenceError | ErrorIssueNotFoundError | ErrorValidationError

export interface ErrorIssueMergeServiceApi {
	/**
	 * Fold `sourceIds` into `targetId`: their fingerprints land on the target from now
	 * on, their counts add to it, and each source is archived pointing at the target.
	 */
	readonly mergeIssues: (
		orgId: OrgId,
		actorId: ActorId,
		targetId: ErrorIssueId,
		sourceIds: ReadonlyArray<ErrorIssueId>,
	) => Effect.Effect<ErrorIssueDocument, MergeError>
	/** Undo one merge: the issue gets its fingerprints back and leaves the archive. */
	readonly unmergeIssue: (
		orgId: OrgId,
		actorId: ActorId,
		issueId: ErrorIssueId,
	) => Effect.Effect<ErrorIssueDocument, MergeError>
	/**
	 * Take back a fingerprint the grouping key gave this issue, and pin it out of every
	 * group: its next occurrence opens its own issue. Only `group` aliases detach; a merged
	 * issue's hashes come back by unmerging it.
	 */
	readonly detachFingerprint: (
		orgId: OrgId,
		actorId: ActorId,
		issueId: ErrorIssueId,
		fingerprintHash: string,
	) => Effect.Effect<ErrorIssueDocument, MergeError>
}

const invalid = (message: string, details: ReadonlyArray<string> = []) =>
	new ErrorValidationError({ message, details: [...details] })

const make: Effect.Effect<ErrorIssueMergeServiceApi, never, Database | ErrorIssueWorkflowService> =
	Effect.gen(function* () {
		const database = yield* Database
		const workflow = yield* ErrorIssueWorkflowService
		const dbExecute = makeErrorDatabaseExecute(database, "ErrorIssueMergeService")

		/**
		 * The org's tick cursor, then the issues in id order. Holding the cursor keeps the
		 * errors tick from landing a window between our reads and writes, which could put a
		 * merged issue's occurrences back on it; one ordered lock keeps overlapping merges
		 * from deadlocking.
		 */
		const lockIssues = (db: MapleDb, orgId: OrgId, ids: ReadonlyArray<ErrorIssueId>) =>
			Effect.gen(function* () {
				yield* db.run(
					PG.from(ErrorTickStates)
						.select("orgId")
						.where(($) => [$.orgId.eq(orgId)])
						.forUpdate(),
				)
				return yield* db.run(
					PG.from(ErrorIssues)
						.select()
						.where(($) => [$.orgId.eq(orgId), $.id.in_(...ids)])
						.orderBy(["id", "asc"])
						.forUpdate(),
				)
			})

		const mergeProblem = (target: ErrorIssueRow, source: ErrorIssueRow): string | undefined => {
			if (source.kind !== "error") return `${source.id} is an ${source.kind} issue`
			if (source.mergedIntoIssueId !== null) return `${source.id} is already merged into another issue`
			if (source.archivedAt !== null) return `${source.id} is archived`
			if (source.id === target.id) return "an issue cannot be merged into itself"
			return undefined
		}

		const mergeIssues: ErrorIssueMergeServiceApi["mergeIssues"] = Effect.fn(
			"ErrorIssueMergeService.mergeIssues",
		)(function* (orgId, actorId, targetId, sourceIds) {
			const sources = Arr.dedupe(Arr.filter(sourceIds, (id) => id !== targetId))
			yield* Effect.annotateCurrentSpan({
				orgId,
				"maple.issue.id": targetId,
				"maple.issue.merge.source_count": sources.length,
			})
			if (sources.length === 0) return yield* invalid("Pick at least one other issue to merge in.")
			if (sources.length > MAX_ISSUE_MERGE_SOURCES) {
				return yield* invalid(`Merge at most ${MAX_ISSUE_MERGE_SOURCES} issues at a time.`)
			}
			const timestamp = yield* Clock.currentTimeMillis

			yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						const rows = yield* lockIssues(db, orgId, [targetId, ...sources])
						const found = Arr.findFirst(rows, (row) => row.id === targetId)
						if (Option.isNone(found)) return yield* ErrorIssueNotFoundError.forIssue(targetId)
						const target = found.value
						if (target.kind !== "error") return yield* invalid("Only error issues can be merged.")
						if (target.mergedIntoIssueId !== null || target.archivedAt !== null) {
							return yield* invalid("The issue to keep is archived or merged away.")
						}
						const missing = Arr.findFirst(
							sources,
							(id) => !Arr.some(rows, (row) => row.id === id),
						)
						if (Option.isSome(missing))
							return yield* ErrorIssueNotFoundError.forIssue(missing.value)
						const merged = Arr.filter(rows, (row) => row.id !== targetId)
						const problems = Arr.flatMap(merged, (row) => {
							const problem = mergeProblem(target, row)
							return problem === undefined ? [] : [problem]
						})
						if (problems.length > 0)
							return yield* invalid("These issues cannot be merged.", problems)

						yield* foldIssues(db, {
							orgId,
							target,
							sources: merged,
							timestamp,
							event: (issueId, payload) =>
								workflow.buildEvent(orgId, issueId, actorId, "merge", timestamp, { payload }),
						})
					}),
				),
			)
			yield* workflow.recordEventAudit(orgId, targetId, actorId, "merge", {})
			const kept = yield* workflow.requireIssue(orgId, targetId)
			return yield* workflow.hydrateIssue(orgId, kept)
		})

		const unmergeIssue: ErrorIssueMergeServiceApi["unmergeIssue"] = Effect.fn(
			"ErrorIssueMergeService.unmergeIssue",
		)(function* (orgId, actorId, issueId) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.issue.id": issueId })
			const timestamp = yield* Clock.currentTimeMillis
			yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						const [unlocked] = yield* db.run(
							PG.from(ErrorIssues)
								.select("mergedIntoIssueId")
								.where(($) => [$.orgId.eq(orgId), $.id.eq(issueId)]),
						)
						if (unlocked === undefined) return yield* ErrorIssueNotFoundError.forIssue(issueId)
						if (unlocked.mergedIntoIssueId === null) {
							return yield* invalid("This issue is not merged into another.")
						}
						const locked = yield* lockIssues(db, orgId, [issueId, unlocked.mergedIntoIssueId])
						const lockedIssue = Arr.findFirst(locked, (row) => row.id === issueId)
						const targetId = Option.getOrNull(
							Option.map(lockedIssue, (row) => row.mergedIntoIssueId),
						)
						// Re-read under the lock: a concurrent unmerge or merge may have moved it.
						if (Option.isNone(lockedIssue) || targetId !== unlocked.mergedIntoIssueId) {
							return yield* invalid("This issue changed while unmerging; try again.")
						}
						const issue = lockedIssue.value
						const target = Arr.findFirst(locked, (row) => row.id === targetId)

						// Its own hash goes back to being its primary; any others it brought
						// become its aliases again.
						yield* db.run(
							PG.deleteFrom(ErrorIssueFingerprints).where(($) => [
								$.orgId.eq(orgId),
								$.originIssueId.eq(issueId),
								$.fingerprintHash.eq(issue.fingerprintHash),
							]),
						)
						yield* db.run(
							PG.update(ErrorIssueFingerprints)
								.set({ issueId, originIssueId: null })
								.where(($) => [$.orgId.eq(orgId), $.originIssueId.eq(issueId)]),
						)
						yield* db.run(
							PG.update(ErrorIssues)
								.set({ mergedIntoIssueId: null, archivedAt: null, updatedAt: timestamp })
								.where(($) => [$.orgId.eq(orgId), $.id.eq(issueId)]),
						)
						// Someone said these are not one bug: their grouping key must not fold
						// them back on the next tick.
						const handedBack = yield* db.run(
							PG.from(ErrorIssueFingerprints)
								.select("fingerprintHash")
								.where(($) => [$.orgId.eq(orgId), $.issueId.eq(issueId)]),
						)
						yield* pinGroupingKeys(
							db,
							orgId,
							[issue.fingerprintHash, ...Arr.map(handedBack, (row) => row.fingerprintHash)],
							timestamp,
						)
						if (Option.isSome(target)) {
							yield* db.run(
								PG.update(ErrorIssues)
									.set({
										occurrenceCount: Num.ReducerMax.combine(
											0,
											Num.subtract(target.value.occurrenceCount, issue.occurrenceCount),
										),
										updatedAt: timestamp,
									})
									.where(($) => [$.orgId.eq(orgId), $.id.eq(targetId)]),
							)
						}
						yield* db.run(
							PG.insertInto(ErrorIssueEvents).values([
								workflow.buildEvent(orgId, issueId, actorId, "unmerge", timestamp, {
									payload: { role: "source", fromIssueId: targetId },
								}),
								workflow.buildEvent(orgId, targetId, actorId, "unmerge", timestamp, {
									payload: {
										role: "target",
										issueId,
										label: issue.errorLabel || issue.exceptionType,
									},
								}),
							]),
						)
					}),
				),
			)
			yield* workflow.recordEventAudit(orgId, issueId, actorId, "unmerge", {})
			const restored = yield* workflow.requireIssue(orgId, issueId)
			return yield* workflow.hydrateIssue(orgId, restored)
		})

		const detachFingerprint: ErrorIssueMergeServiceApi["detachFingerprint"] = Effect.fn(
			"ErrorIssueMergeService.detachFingerprint",
		)(function* (orgId, actorId, issueId, fingerprintHash) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.issue.id": issueId })
			const timestamp = yield* Clock.currentTimeMillis
			yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						const [issue] = yield* lockIssues(db, orgId, [issueId])
						if (issue === undefined) return yield* ErrorIssueNotFoundError.forIssue(issueId)
						const [alias] = yield* db.run(
							PG.from(ErrorIssueFingerprints)
								.select("source", "originIssueId")
								.where(($) => [
									$.orgId.eq(orgId),
									$.issueId.eq(issueId),
									$.fingerprintHash.eq(fingerprintHash),
								]),
						)
						if (alias === undefined) {
							return yield* invalid(
								fingerprintHash === issue.fingerprintHash
									? "This is the issue's own fingerprint and stays with it."
									: "This issue does not hold that fingerprint.",
							)
						}
						if (alias.source !== "group" || alias.originIssueId !== null) {
							return yield* invalid(
								alias.source === "merge" || alias.originIssueId !== null
									? "This fingerprint came with a merged issue: unmerge that issue instead."
									: "This fingerprint carried the issue across a fingerprint version, so it stays.",
							)
						}
						yield* db.run(
							PG.deleteFrom(ErrorIssueFingerprints).where(($) => [
								$.orgId.eq(orgId),
								$.fingerprintHash.eq(fingerprintHash),
							]),
						)
						yield* pinGroupingKeys(db, orgId, [fingerprintHash], timestamp)
						yield* db.run(
							PG.insertInto(ErrorIssueEvents).values([
								workflow.buildEvent(orgId, issueId, actorId, "unmerge", timestamp, {
									payload: {
										role: "target",
										label: `fingerprint ${fingerprintHash}`,
										fingerprintHash,
									},
								}),
							]),
						)
					}),
				),
			)
			yield* workflow.recordEventAudit(orgId, issueId, actorId, "unmerge", {})
			const detached = yield* workflow.requireIssue(orgId, issueId)
			return yield* workflow.hydrateIssue(orgId, detached)
		})

		return { mergeIssues, unmergeIssue, detachFingerprint }
	})

export class ErrorIssueMergeService extends Context.Service<
	ErrorIssueMergeService,
	ErrorIssueMergeServiceApi
>()("@maple/backend/services/errors/ErrorIssueMergeService", { make }) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(ErrorIssueWorkflowService.layer))
}
