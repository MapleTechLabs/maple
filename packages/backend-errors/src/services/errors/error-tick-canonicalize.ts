import * as PG from "@maple-dev/effect-orm/postgres"
import {
	ErrorFingerprintCandidates,
	ErrorGroupingKeys,
	ErrorIssueFingerprints,
	ErrorIssues,
	type ErrorIssueRow,
} from "@maple/db/tables"
import type { MapleDbError } from "@maple/db/client"
import type { ErrorIssueId, OrgId, WorkflowState } from "@maple/domain/http"
import { loadOrgGrouping, pinGroupingKeys } from "./grouping-keys"
import { foldIssues } from "./issue-fold"
import { mergeVersions } from "./issue-versions"
import { mergeEnvironmentObservations } from "./error-notification-routing"
import {
	BULK_CHUNK_ROWS,
	buildEvent,
	inChunks,
	type ErrorTickScanRow,
	type ErrorTickTransaction,
	type PersistErrorTickWindowInput,
} from "./error-tick-types"
import { Array as Arr, Effect, Number as Num, Order, Option } from "effect"

/**
 * Stamp a scan row's reporting service onto its notification observations before
 * canonicalization replaces `row.serviceName` with a merged owner issue's display service.
 */
export const withReportingService = (row: ErrorTickScanRow): ErrorTickScanRow => {
	const existing = row.environmentObservations ?? []
	if (existing.length > 0) {
		return {
			...row,
			environmentObservations: Arr.map(existing, (obs) => ({
				...obs,
				serviceName: obs.serviceName ?? row.serviceName,
			})),
		}
	}
	if (row.count <= 0) return row
	return {
		...row,
		environmentObservations: [
			{
				deploymentEnv: "",
				serviceName: row.serviceName,
				count: row.count,
				serviceVersions: row.serviceVersions,
			},
		],
	}
}

/**
 * The scan groups by fingerprint, so duplicates are not expected — but a
 * multi-row `ON CONFLICT DO UPDATE` errors outright if the same conflict target
 * appears twice in one statement, so collapsing them is a correctness
 * requirement of the batched write rather than defensive tidying.
 */
export const mergeScanRows = (rows: ReadonlyArray<ErrorTickScanRow>): ReadonlyArray<ErrorTickScanRow> => {
	const merged = new Map<string, ErrorTickScanRow>()
	for (const row of rows) {
		const prior = merged.get(row.fingerprintHash)
		merged.set(
			row.fingerprintHash,
			prior
				? {
						...row,
						count: Num.sum(prior.count, row.count),
						serviceVersions: mergeVersions(prior.serviceVersions, row.serviceVersions),
						environmentObservations: mergeEnvironmentObservations(
							prior.environmentObservations ?? [],
							row.environmentObservations ?? [],
						),
						firstSeenMs: Num.ReducerMin.combine(prior.firstSeenMs, row.firstSeenMs),
						lastSeenMs: Num.ReducerMax.combine(prior.lastSeenMs, row.lastSeenMs),
					}
				: row,
		)
	}
	return [...merged.values()]
}

/** The issue fields a hash's occurrences are written under. */
const ownerColumns = (issue: PG.ColumnAccessor<typeof ErrorIssues.columns>) => ({
	id: issue.id,
	fingerprintHash: issue.fingerprintHash,
	serviceName: issue.serviceName,
	exceptionType: issue.exceptionType,
	exceptionMessage: issue.exceptionMessage,
	errorLabel: issue.errorLabel,
	topFrame: issue.topFrame,
})

type Owner = { readonly id: ErrorIssueId } & Pick<
	ErrorTickScanRow,
	"fingerprintHash" | "serviceName" | "exceptionType" | "exceptionMessage" | "errorLabel" | "topFrame"
>

const ownerOf = (issue: ErrorIssueRow): Owner => ({
	id: issue.id,
	fingerprintHash: issue.fingerprintHash,
	serviceName: issue.serviceName,
	exceptionType: issue.exceptionType,
	exceptionMessage: issue.exceptionMessage,
	errorLabel: issue.errorLabel,
	topFrame: issue.topFrame,
})

/** The issue each hash belongs to through an alias (a merge or an earlier re-key). */
export const aliasOwners = (tx: ErrorTickTransaction, orgId: OrgId, hashes: ReadonlyArray<string>) =>
	inChunks(hashes, (chunk) =>
		tx.run(
			PG.from(ErrorIssueFingerprints)
				.innerJoin(ErrorIssues, "issue", (alias, issue) => issue.id.eq(alias.issueId))
				.select(($) => ({ alias: $.fingerprintHash, ...ownerColumns($.issue) }))
				.where(($) => [$.orgId.eq(orgId), $.issue.orgId.eq(orgId), $.fingerprintHash.in_(...chunk)]),
		),
	).pipe(
		Effect.map((rows) => new Map<string, Owner>(Arr.map(rows, ({ alias, ...owner }) => [alias, owner]))),
	)

/** The hashes a bump replaced with this row's, without the row's own. */
const lineageOf = (row: ErrorTickScanRow) =>
	Arr.filter(row.previousFingerprintHashes ?? [], (hash) => hash !== row.fingerprintHash)

/**
 * Every hash whose issue this row's hash belongs with: the ones a bump replaced, and the
 * ones sharing its grouping key. Both are resolved alike: the row joins their issue, and
 * issues they disagree on are folded into one.
 */
const relatedHashesOf = (row: ErrorTickScanRow) =>
	Arr.dedupe([
		...lineageOf(row),
		...Arr.filter(row.groupedFingerprintHashes ?? [], (hash) => hash !== row.fingerprintHash),
	])

/** Each row's hash and its previous ones, once. A set, as a wide window holds thousands. */
const hashesWithPrevious = (rows: ReadonlyArray<ErrorTickScanRow>): Array<string> => [
	...new Set(Arr.flatMap(rows, (row) => [row.fingerprintHash, ...relatedHashesOf(row)])),
]

/**
 * Which of several old issues a bump folds into one keeps the new hash: the one
 * somebody is working, then the busiest, then the oldest. The id settles a tie,
 * so the keeper never depends on the order the rows were read in.
 */
const REKEY_STATE_RANK = {
	in_progress: 0,
	in_review: 1,
	verifying: 2,
	todo: 3,
	regressed: 4,
	triage: 5,
	wontfix: 6,
	done: 7,
	cancelled: 8,
} as const satisfies Readonly<Record<WorkflowState, number>>
const SETTLED_STATES: ReadonlySet<WorkflowState> = new Set(["wontfix", "done", "cancelled"])

const rekeyOrder = (a: ErrorIssueRow, b: ErrorIssueRow) => {
	const byState = Num.subtract(REKEY_STATE_RANK[a.workflowState], REKEY_STATE_RANK[b.workflowState])
	if (byState !== 0) return byState
	if (b.occurrenceCount !== a.occurrenceCount) return Num.subtract(b.occurrenceCount, a.occurrenceCount)
	if (a.firstSeenAt !== b.firstSeenAt) return Num.subtract(a.firstSeenAt, b.firstSeenAt)
	return Order.String(a.id, b.id)
}

/**
 * Hand a fingerprint version bump's new hashes to the issues their previous hashes
 * belong to, recording each as a `rekey` alias, so a bump carries every issue's
 * state instead of opening new ones. Where the bump folds several old issues into
 * one hash, the first by `rekeyOrder` keeps it and the rest are folded into it,
 * whether their previous hashes arrive in one tick or over several. Hashes sharing a
 * grouping key take the same path, recorded as `group` aliases.
 * Takes the aliases of the rows' hashes and of their previous hashes, and returns
 * the issue each row's hash belongs to through an alias once the pass is done.
 */
export const rekeyOwners = (
	tx: ErrorTickTransaction,
	input: PersistErrorTickWindowInput,
	rows: ReadonlyArray<ErrorTickScanRow>,
	aliased: ReadonlyMap<string, Owner>,
): Effect.Effect<ReadonlyMap<string, Owner>, MapleDbError> =>
	Effect.gen(function* () {
		const orgId = input.orgId
		const bumped = Arr.filter(rows, (row) => relatedHashesOf(row).length > 0)
		if (bumped.length === 0) return aliased
		// An alias wins over a primary: a merged-away issue's old hash belongs to the issue it was merged into.
		const unaliased = Arr.filter(hashesWithPrevious(bumped), (hash) => !aliased.has(hash))
		const byPrimary = yield* inChunks(unaliased, (chunk) =>
			tx.run(
				PG.from(ErrorIssues)
					.select("id", "fingerprintHash")
					.where(($) => [$.orgId.eq(orgId), $.kind.eq("error"), $.fingerprintHash.in_(...chunk)]),
			),
		)
		const primaryOwners = new Map(Arr.map(byPrimary, (issue) => [issue.fingerprintHash, issue.id]))
		const ownerIdOf = (hash: string) => aliased.get(hash)?.id ?? primaryOwners.get(hash)
		const ownersOf = (hashes: ReadonlyArray<string>) =>
			Arr.flatMap(hashes, (hash) => {
				const id = ownerIdOf(hash)
				return id === undefined ? [] : [id]
			})
		const groups = Arr.map(bumped, (row) => {
			const ownId = ownerIdOf(row.fingerprintHash)
			const previousIds = ownersOf(relatedHashesOf(row))
			return {
				row,
				ownId,
				lineageIds: ownersOf(lineageOf(row)),
				// An issue the new hash opened in a tick that had no lineage. Grouping has no
				// stray: hashes sharing a key are peers, and the worked issue keeps them.
				strayId: aliased.has(row.fingerprintHash) || lineageOf(row).length === 0 ? undefined : ownId,
				issueIds: Arr.dedupe(ownId === undefined ? previousIds : [ownId, ...previousIds]),
			}
		})
		// Once a bump has landed, a hash and its previous hashes resolve to one issue on
		// every tick: nothing to load and nothing to write.
		const unsettled = Arr.filter(
			groups,
			(group) => group.issueIds.length > (group.ownId === undefined ? 0 : 1),
		)
		if (unsettled.length === 0) return aliased
		const candidates = yield* inChunks(
			[...new Set(Arr.flatMap(unsettled, (group) => group.issueIds))],
			(chunk) =>
				tx.run(
					// Locked, in id order: a transition committed since the scan is what the fold sees.
					PG.from(ErrorIssues)
						.select()
						.where(($) => [$.orgId.eq(orgId), $.id.in_(...chunk), $.mergedIntoIssueId.isNull()])
						.orderBy(["id", "asc"])
						.forUpdate(),
				),
		)
		const issueById = new Map(Arr.map(candidates, (issue) => [issue.id, issue]))
		// An issue folded earlier in this pass is reached through the one it was folded into.
		const foldedInto = new Map<ErrorIssueId, ErrorIssueId>()
		const survivor = (id: ErrorIssueId): ErrorIssueId => {
			const next = foldedInto.get(id)
			return next === undefined ? id : survivor(next)
		}
		const rekeyedTo = yield* Effect.forEach(unsettled, ({ row, ownId, strayId, issueIds, lineageIds }) =>
			Effect.gen(function* () {
				// The stray goes last whatever its state: the old issue is the one somebody
				// triaged, and an ignored one must stay ignored.
				// A stray folded earlier in this pass is reached through its survivor.
				const stray = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(strayId), survivor))
				const strayLast = (issue: ErrorIssueRow) => (issue.id === stray ? 1 : 0)
				const order = (a: ErrorIssueRow, b: ErrorIssueRow) =>
					strayLast(a) === strayLast(b)
						? rekeyOrder(a, b)
						: Num.subtract(strayLast(a), strayLast(b))
				const reached = Arr.flatMap(Arr.dedupe(Arr.map(issueIds, survivor)), (id) => {
					const issue = issueById.get(id)
					return issue === undefined ? [] : [issue]
				}).sort(order)
				// A grouping key never folds a settled issue (ignored, fixed, cancelled). The row's
				// own issue and its bump lineage fold as before; key-only siblings join only live
				// issues, and a new hash with only settled siblings joins the first.
				const own = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(ownId), survivor))
				const lineage = new Set(Arr.map(lineageIds, survivor))
				const keyOnly = (issue: ErrorIssueRow) => issue.id !== own && !lineage.has(issue.id)
				const settled = (issue: ErrorIssueRow) => SETTLED_STATES.has(issue.workflowState)
				const base = Arr.filter(reached, (issue) => !keyOnly(issue))
				// A settled issue on the row's own side keeps the lineage fold as it was: no key peer joins.
				const issues = Arr.some(base, settled)
					? base
					: Arr.filter(reached, (issue) => !(keyOnly(issue) && settled(issue)))
				if (issues.length === 0) {
					const [first] = reached
					return ownId === undefined && first !== undefined
						? [[row.fingerprintHash, first.id, "group" as const] as const]
						: []
				}
				const [keeper, ...rest] = issues
				if (keeper === undefined) return []
				if (rest.length > 0) {
					Arr.forEach(rest, (issue) => foldedInto.set(issue.id, keeper.id))
					// Folding writes totals from the row it is given, so keep the latest one.
					const folded = yield* foldIssues(tx, {
						orgId,
						target: keeper,
						sources: rest,
						timestamp: input.windowEndMs,
						event: (issueId, payload) => buildEvent(input, issueId, "merge", { payload }),
					})
					issueById.set(folded.id, folded)
				}
				// A hash that had a live issue already resolves to the keeper: the fold moved
				// that issue's aliases and made its primary hash one.
				// `rekey` only when a bump's lineage reached the keeper; siblings alone are `group`.
				const source = Arr.some(lineageIds, (id) => survivor(id) === keeper.id)
					? ("rekey" as const)
					: ("group" as const)
				return ownId !== undefined && issueById.has(ownId)
					? []
					: [[row.fingerprintHash, keeper.id, source] as const]
			}),
		).pipe(Effect.map(Arr.flatten))
		// A later row may have folded an earlier row's keeper away: alias to the survivor.
		const rekeyed = Arr.flatMap(rekeyedTo, ([fingerprintHash, keeperId, source]) => {
			const issue = issueById.get(survivor(keeperId))
			return issue === undefined ? [] : [[fingerprintHash, ownerOf(issue), source] as const]
		})
		yield* Effect.forEach(
			Arr.chunksOf(rekeyed, BULK_CHUNK_ROWS),
			(chunk) =>
				tx.run(
					PG.insertInto(ErrorIssueFingerprints)
						.values(
							Arr.map(chunk, ([fingerprintHash, owner, source]) => ({
								orgId,
								fingerprintHash,
								issueId: owner.id,
								source,
								originIssueId: null,
								createdAt: input.windowEndMs,
							})),
						)
						.onConflictDoNothing(),
				),
			{ discard: true },
		)
		if (foldedInto.size === 0) {
			return new Map([...Arr.map(rekeyed, ([hash, owner]) => [hash, owner] as const), ...aliased])
		}
		// A fold moved its sources' hashes to the keeper, and any row in the window may
		// resolve through one of them: read the aliases as they now stand.
		return yield* aliasOwners(
			tx,
			orgId,
			Arr.map(rows, (row) => row.fingerprintHash),
		)
	})

/**
 * Siblings were read before this transaction took the cursor lock: re-read the org's rules
 * and the pins under the lock, and drop siblings an edit or an unmerge has voided since.
 */
const withCurrentGroups = (
	tx: ErrorTickTransaction,
	input: PersistErrorTickWindowInput,
	rows: ReadonlyArray<ErrorTickScanRow>,
): Effect.Effect<ReadonlyArray<ErrorTickScanRow>, MapleDbError> =>
	Effect.gen(function* () {
		const orgId = input.orgId
		// A pin carries over a bump: read the previous hashes' pins under the lock, and pin the
		// new hash before it can group. Runs whether or not this window's keys were read.
		const previous = Arr.dedupe(Arr.flatMap(rows, lineageOf))
		const pinnedPreviousRows = yield* inChunks(previous, (chunk) =>
			tx.run(
				PG.from(ErrorGroupingKeys)
					.select("fingerprintHash")
					.where(($) => [$.orgId.eq(orgId), $.pinned.eq(true), $.fingerprintHash.in_(...chunk)]),
			),
		)
		const pinnedPrevious = new Set(Arr.map(pinnedPreviousRows, (row) => row.fingerprintHash))
		const inheriting = Arr.filter(rows, (row) =>
			Arr.some(lineageOf(row), (hash) => pinnedPrevious.has(hash)),
		)
		if (inheriting.length > 0) {
			yield* pinGroupingKeys(
				tx,
				orgId,
				Arr.map(inheriting, (row) => row.fingerprintHash),
				input.windowEndMs,
			)
		}
		const inherits = new Set(Arr.map(inheriting, (row) => row.fingerprintHash))
		const lineagePinned = Arr.map(rows, (row) =>
			inherits.has(row.fingerprintHash) ? { ...row, groupedFingerprintHashes: [] } : row,
		)
		return yield* withoutStaleSiblings(tx, input, lineagePinned)
	})

const withoutStaleSiblings = (
	tx: ErrorTickTransaction,
	input: PersistErrorTickWindowInput,
	rows: ReadonlyArray<ErrorTickScanRow>,
): Effect.Effect<ReadonlyArray<ErrorTickScanRow>, MapleDbError> =>
	Effect.gen(function* () {
		const orgId = input.orgId
		const grouped = Arr.dedupe(
			Arr.flatMap(rows, (row) =>
				(row.groupedFingerprintHashes ?? []).length === 0
					? []
					: [row.fingerprintHash, ...(row.groupedFingerprintHashes ?? [])],
			),
		)
		if (grouped.length === 0) return rows
		// Rules saved since the siblings were computed void them: keys under old rules never fold.
		const grouping = yield* loadOrgGrouping(tx, orgId)
		if (grouping.digest !== input.groupingDigest) {
			return Arr.map(rows, (row) => ({ ...row, groupedFingerprintHashes: [] }))
		}
		const pinnedRows = yield* inChunks(grouped, (chunk) =>
			tx.run(
				PG.from(ErrorGroupingKeys)
					.select("fingerprintHash")
					.where(($) => [$.orgId.eq(orgId), $.pinned.eq(true), $.fingerprintHash.in_(...chunk)]),
			),
		)
		if (pinnedRows.length === 0) return rows
		const pinned = new Set(Arr.map(pinnedRows, (row) => row.fingerprintHash))
		return Arr.map(rows, (row) => ({
			...row,
			groupedFingerprintHashes: pinned.has(row.fingerprintHash)
				? []
				: Arr.filter(row.groupedFingerprintHashes ?? [], (hash) => !pinned.has(hash)),
		}))
	})

/**
 * A redirected hash's buffered candidate counts travel with its occurrences: they are added
 * to the row it now rides on and the candidate rows are consumed, so a group is not undercounted.
 */
const withBufferedCandidates = (
	tx: ErrorTickTransaction,
	orgId: OrgId,
	redirected: ReadonlyArray<{ readonly from: string; readonly row: ErrorTickScanRow }>,
): Effect.Effect<ReadonlyArray<ErrorTickScanRow>, MapleDbError> =>
	Effect.gen(function* () {
		const moved = Arr.dedupe(
			Arr.flatMap(redirected, ({ from, row }) => (from === row.fingerprintHash ? [] : [from])),
		)
		if (moved.length === 0) return Arr.map(redirected, ({ row }) => row)
		const buffered = yield* inChunks(moved, (chunk) =>
			tx.run(
				PG.deleteFrom(ErrorFingerprintCandidates)
					.where(($) => [$.orgId.eq(orgId), $.fingerprintHash.in_(...chunk)])
					.returning("fingerprintHash", "occurrenceCount", "firstSeenAt", "serviceVersionsJson"),
			),
		)
		const bufferedOf = new Map(Arr.map(buffered, (row) => [row.fingerprintHash, row] as const))
		return Arr.map(redirected, ({ from, row }) => {
			const candidate = from === row.fingerprintHash ? undefined : bufferedOf.get(from)
			return candidate === undefined
				? row
				: {
						...row,
						count: Num.sum(row.count, candidate.occurrenceCount),
						firstSeenMs: Num.ReducerMin.combine(row.firstSeenMs, candidate.firstSeenAt),
						serviceVersions: mergeVersions(candidate.serviceVersionsJson, row.serviceVersions),
					}
		})
	})

/**
 * Unowned hashes in one window sharing a key open one issue: the first by string order
 * leads, the rest ride on its row and are aliased to its issue after the upsert.
 */
export const groupPeers = (
	rows: ReadonlyArray<ErrorTickScanRow>,
	buffered: ReadonlySet<string>,
): ReadonlyMap<string, string> => {
	// Members: this window's hashes, and siblings still buffered as candidates from earlier ones,
	// so a group's occurrences keep adding up under one leader until it is promoted.
	const inWindow = new Set([...Arr.map(rows, (row) => row.fingerprintHash), ...buffered])
	const parent = new Map<string, string>()
	const root = (hash: string): string => {
		const up = parent.get(hash)
		return up === undefined || up === hash ? hash : root(up)
	}
	Arr.forEach(rows, (row) =>
		Arr.forEach(row.groupedFingerprintHashes ?? [], (peer) => {
			if (!inWindow.has(peer)) return
			const a = root(row.fingerprintHash)
			const b = root(peer)
			if (a !== b) parent.set(a < b ? b : a, a < b ? a : b)
		}),
	)
	// Buffered siblings follow too, so their counts are consumed and they are aliased on promotion.
	return new Map(
		Arr.flatMap([...inWindow], (hash) => {
			const leader = root(hash)
			return leader === hash ? [] : [[hash, leader] as const]
		}),
	)
}

export interface CanonicalRows {
	readonly rows: ReadonlyArray<ErrorTickScanRow>
	/** Follower hash to the leader hash whose issue it joins (`groupPeers`). */
	readonly peers: ReadonlyMap<string, string>
}

/**
 * Rewrite each fingerprint an issue owns through an alias, or that a version bump
 * re-keyed or a grouping key joined, to that issue, then merge again: two hashes of one
 * issue in a window must be one upsert row. The owner keeps its own title and service.
 */
export const canonicalizeScanRows = (
	tx: ErrorTickTransaction,
	input: PersistErrorTickWindowInput,
	rows: ReadonlyArray<ErrorTickScanRow>,
): Effect.Effect<CanonicalRows, MapleDbError> =>
	Effect.gen(function* () {
		const orgId = input.orgId
		if (rows.length === 0) return { rows, peers: new Map() }
		// One read covers the rows' hashes and the previous hashes a bump resolves them through.
		const aliased = yield* aliasOwners(tx, orgId, hashesWithPrevious(rows))
		const current = yield* withCurrentGroups(tx, input, rows)
		const owners = yield* rekeyOwners(tx, input, current, aliased)
		const ownerOfRow = (row: ErrorTickScanRow) => owners.get(row.fingerprintHash)
		const unowned = Arr.filter(current, (row) => ownerOfRow(row) === undefined)
		// Peers are hashes with no issue at all: one with its own issue is not new.
		const primaryRows = yield* inChunks(
			Arr.map(
				Arr.filter(unowned, (row) => (row.groupedFingerprintHashes ?? []).length > 0),
				(row) => row.fingerprintHash,
			),
			(chunk) =>
				tx.run(
					PG.from(ErrorIssues)
						.select("fingerprintHash")
						.where(($) => [
							$.orgId.eq(orgId),
							$.kind.eq("error"),
							$.fingerprintHash.in_(...chunk),
						]),
				),
		)
		const primaries = new Set(Arr.map(primaryRows, (row) => row.fingerprintHash))
		const newcomers = Arr.filter(unowned, (row) => !primaries.has(row.fingerprintHash))
		const siblingHashes = Arr.dedupe(Arr.flatMap(newcomers, (row) => row.groupedFingerprintHashes ?? []))
		const bufferedRows = yield* inChunks(siblingHashes, (chunk) =>
			tx.run(
				PG.from(ErrorFingerprintCandidates)
					.select("fingerprintHash")
					.where(($) => [$.orgId.eq(orgId), $.fingerprintHash.in_(...chunk)]),
			),
		)
		const peers = groupPeers(newcomers, new Set(Arr.map(bufferedRows, (row) => row.fingerprintHash)))
		if (!Arr.some(rows, (row) => ownerOfRow(row) !== undefined) && peers.size === 0) {
			return { rows, peers }
		}
		const redirected = [
			...Arr.flatMap(rows, (row) => {
				const owner = ownerOfRow(row)
				if (owner === undefined) return []
				const { id: _id, ...fields } = owner
				return [{ from: row.fingerprintHash, row: { ...row, ...fields } }]
			}),
			...Arr.map(
				Arr.filter(unowned, (row) => peers.has(row.fingerprintHash)),
				(row) => ({
					from: row.fingerprintHash,
					row: { ...row, fingerprintHash: peers.get(row.fingerprintHash) ?? row.fingerprintHash },
				}),
			),
			// A buffered follower has no row this window: an empty one on its leader carries its
			// candidate counts over (`withBufferedCandidates`).
			...Arr.flatMap([...peers], ([follower, leader]) => {
				if (Arr.some(unowned, (row) => row.fingerprintHash === follower)) return []
				const host = Arr.findFirst(
					unowned,
					(row) => (peers.get(row.fingerprintHash) ?? row.fingerprintHash) === leader,
				)
				return host._tag === "None"
					? []
					: [
							{
								from: follower,
								row: {
									...host.value,
									fingerprintHash: leader,
									count: 0,
									serviceVersions: [],
									environmentObservations: [],
								},
							},
						]
			}),
		]
		const carried = yield* withBufferedCandidates(tx, orgId, redirected)
		// The merge keeps the last row's display fields, so redirected rows go first and an
		// issue's own observation in this window wins over its stored fields.
		return {
			peers,
			rows: mergeScanRows([
				...carried,
				...Arr.filter(unowned, (row) => !peers.has(row.fingerprintHash)),
			]),
		}
	})
