import { randomUUID } from "node:crypto"
import { type OrgId } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	AnomalyDetectorSettings,
	AnomalyDetectorStates,
	type AnomalyDetectorStateRow,
	AnomalyIncidents,
	type AnomalyIncidentRow,
} from "@maple/db/tables"
import { Array as Arr, Effect, MutableHashMap, Number as Num, Option } from "effect"
import { transitionRow } from "@maple/backend-platform/transition-row"
import type { AnomalyEvaluation } from "./detection"
import { batchDetectorStates, effectiveOtherStates } from "./detector-state-batch"
import {
	attachKeyFor,
	canAttach,
	headlineSeverity,
	markFingerprintResolved,
	REOPEN_WINDOW_MS,
	shouldReopen,
	upsertFingerprintEntry,
	type IncidentFingerprintEntry,
} from "./consolidation"
import { decodeIncidentIdSync, type AnomalyDbExecute, parseRowFingerprints } from "./incident-model"
import { type makeDetectorInputs, type IncidentRuntime } from "./detector-inputs"

const MAX_OPENS_PER_TICK = 10

/**
 * Tick-side resolve, guarded on the incident still being open (plus the reopen count or staleness
 * the tick read). A manual resolve or an overlapping tick's reopen wins: false, nothing written.
 */
const resolveOpenIncident = (
	db: MapleDb,
	orgId: OrgId,
	incidentId: AnomalyIncidentRow["id"],
	set: Omit<Partial<AnomalyIncidentRow>, "status">,
	guard: { readonly reopenCount?: number; readonly triggeredBefore?: number },
) =>
	transitionRow({ table: "anomaly_incidents", id: incidentId, from: ["open"], to: "resolved" }, (from) =>
		db.run(
			PG.update(AnomalyIncidents)
				.set({ ...set, status: "resolved" })
				.where(($) => [
					$.orgId.eq(orgId),
					$.id.eq(incidentId),
					$.status.in_(...from),
					...(guard.reopenCount === undefined ? [] : [$.reopenCount.eq(guard.reopenCount)]),
					...(guard.triggeredBefore === undefined
						? []
						: [$.lastTriggeredAt.lt(guard.triggeredBefore)]),
				])
				.returning("id"),
		),
	).pipe(
		Effect.as(true),
		Effect.catchTag("@maple/backend/TransitionConflictError", (conflict) =>
			Effect.logInfo("Skipped anomaly resolve: the incident changed since the tick read it").pipe(
				Effect.annotateLogs({ orgId, incidentId, message: conflict.message }),
				Effect.as(false),
			),
		),
	)

/**
 * Flush accumulated detector states as multi-row upserts.
 *
 * Replaces one `dbExecute` per evaluated series. `set` reads from `excluded.*`
 * rather than per-row literals — with many rows in one statement there is no
 * single literal to write, and `excluded` is the row the statement is
 * currently conflicting on (same pattern as `error-tick-persistence.ts:302`).
 *
 * Dedupe and chunking live in `batchDetectorStates`, which is pure and tested.
 * Every chunk uses the transaction's connection.
 */
const flushDetectorStates = Effect.fnUntraced(function* (
	db: MapleDb,
	writes: MutableHashMap.MutableHashMap<string, AnomalyDetectorStateRow>,
) {
	yield* Effect.forEach(
		batchDetectorStates(Arr.map(Arr.fromIterable(writes), ([, row]) => row)),
		(chunk) =>
			db.run(
				PG.insertInto(AnomalyDetectorStates)
					.values(chunk)
					.onConflictDoUpdate({
						target: ["orgId", "detectorKey"],
						set: (_, excluded) => ({
							consecutiveBreaches: excluded.consecutiveBreaches,
							consecutiveHealthy: excluded.consecutiveHealthy,
							lastStatus: excluded.lastStatus,
							lastValue: excluded.lastValue,
							baselineMedian: excluded.baselineMedian,
							lastSampleCount: excluded.lastSampleCount,
							lastEvaluatedAt: excluded.lastEvaluatedAt,
							openIncidentId: excluded.openIncidentId,
							lastResolvedAt: excluded.lastResolvedAt,
							lastIncidentId: excluded.lastIncidentId,
							updatedAt: excluded.updatedAt,
						}),
					}),
			),
		{ discard: true },
	)
})

const newIncidentId = () => decodeIncidentIdSync(randomUUID())

interface PendingTriage {
	readonly incidentId: AnomalyIncidentRow["id"]
	readonly errorIssueId: AnomalyIncidentRow["errorIssueId"]
	readonly evaluation: AnomalyEvaluation
}

interface TxStats {
	incidentsOpened: number
	incidentsAttached: number
	incidentsReopened: number
	incidentsContinued: number
	incidentsResolved: number
}

interface PersistedDecisions {
	readonly txStats: TxStats
	readonly pendingTriages: ReadonlyArray<PendingTriage>
}

const emptyTxStats = (): TxStats => ({
	incidentsOpened: 0,
	incidentsAttached: 0,
	incidentsReopened: 0,
	incidentsContinued: 0,
	incidentsResolved: 0,
})

const emptyPersisted = (): PersistedDecisions => ({
	txStats: emptyTxStats(),
	pendingTriages: [],
})

type DetectorInputs = Effect.Success<ReturnType<ReturnType<typeof makeDetectorInputs>["prepare"]>>

/** One opener per transaction attempt. Attachments are free even after the opening budget is spent. */
const makeIncidentOpener = (options: {
	readonly db: MapleDb
	readonly orgId: OrgId
	readonly nowMs: number
	readonly txIncidentById: Map<string, IncidentRuntime>
	readonly txOpenSpikeByServiceEnv: Map<string, IncidentRuntime>
	readonly issueIdByFingerprint: DetectorInputs["issueIdByFingerprint"]
	readonly txStats: TxStats
	readonly pendingTriages: PendingTriage[]
}) => {
	const {
		db,
		orgId,
		nowMs,
		txIncidentById,
		txOpenSpikeByServiceEnv,
		issueIdByFingerprint,
		txStats,
		pendingTriages,
	} = options
	let openBudget = MAX_OPENS_PER_TICK
	return Effect.fnUntraced(function* (
		evaluation: AnomalyEvaluation,
		lastIncidentId: AnomalyDetectorStateRow["lastIncidentId"],
		lastResolvedAt: number | null,
	) {
		const errorIssueId =
			evaluation.fingerprintHash !== null
				? (issueIdByFingerprint.get(evaluation.fingerprintHash) ?? null)
				: null

		// 1) Attach: a co-onset error spike on a service that already has
		// an open spike incident is the same underlying event — fold it in
		// instead of opening (and triaging) a duplicate.
		if (evaluation.signalType === "error_spike" && evaluation.fingerprintHash !== null) {
			const attachKey = attachKeyFor(evaluation.serviceName, evaluation.deploymentEnv)
			const target = txOpenSpikeByServiceEnv.get(attachKey)
			if (
				target !== undefined &&
				canAttach(
					{
						firstTriggeredAt: target.row.firstTriggeredAt,
						lastReopenedAt: target.row.lastReopenedAt,
					},
					nowMs,
				)
			) {
				target.entries = upsertFingerprintEntry(target.entries, {
					fingerprintHash: evaluation.fingerprintHash,
					errorIssueId,
					detectorKey: evaluation.detectorKey,
					openedValue: evaluation.value,
					lastValue: evaluation.value,
					severity: evaluation.severity,
					attachedAt: nowMs,
					resolvedAt: null,
				})
				const severity = headlineSeverity(target.entries, target.row.severity)
				const fingerprintsJson = target.entries
				const updated = yield* db.run(
					PG.update(AnomalyIncidents)
						.set({
							fingerprintsJson,
							severity,
							lastTriggeredAt: nowMs,
							updatedAt: nowMs,
						})
						.where(($) => [
							$.orgId.eq(orgId),
							$.id.eq(target.row.id),
							// A manual resolve may race the tick; never attach to
							// a resolved incident.
							$.status.eq("open"),
						])
						.returning("id"),
				)
				if (updated.length === 0) {
					txIncidentById.delete(target.row.id)
					txOpenSpikeByServiceEnv.delete(attachKey)
				} else {
					target.row = {
						...target.row,
						fingerprintsJson,
						severity,
						lastTriggeredAt: nowMs,
					}
					txStats.incidentsAttached = Num.increment(txStats.incidentsAttached)

					return { state: "linked" as const, incidentId: target.row.id }
				}
			}
		}

		// 2) Reopen: a re-breach shortly after an auto-resolve is the same
		// event flapping — reopen the prior incident (keeping its triage
		// result) instead of inserting a duplicate row.
		if (
			openBudget > 0 &&
			lastIncidentId !== null &&
			lastResolvedAt !== null &&
			Num.subtract(nowMs, lastResolvedAt) <= REOPEN_WINDOW_MS
		) {
			const reopenTargetId = lastIncidentId
			const priorRows = yield* db.run(
				PG.from(AnomalyIncidents)
					.select()
					.where(($) => [$.orgId.eq(orgId), $.id.eq(reopenTargetId)])
					.limit(1),
			)
			const prior = priorRows[0]
			if (prior !== undefined && shouldReopen(prior, lastResolvedAt, nowMs)) {
				let entries = parseRowFingerprints(prior)
				if (evaluation.fingerprintHash !== null) {
					const existing = Arr.findFirst(
						entries,
						(e) => e.fingerprintHash === evaluation.fingerprintHash,
					)
					entries = upsertFingerprintEntry(entries, {
						fingerprintHash: evaluation.fingerprintHash,
						errorIssueId: Option.match(existing, {
							onNone: () => errorIssueId,
							onSome: (e) => e.errorIssueId ?? errorIssueId,
						}),
						detectorKey: evaluation.detectorKey,
						openedValue: Option.match(existing, {
							onNone: () => evaluation.value,
							onSome: (e) => e.openedValue,
						}),
						lastValue: evaluation.value,
						severity: evaluation.severity,
						attachedAt: Option.match(existing, {
							onNone: () => nowMs,
							onSome: (e) => e.attachedAt,
						}),
						resolvedAt: null,
					})
				}
				const severity = headlineSeverity(entries, evaluation.severity)
				const fingerprintsJson = entries
				// The reopening series becomes the incident's primary — a
				// consolidated incident may be reopened by any of its
				// fingerprints, and `detectorKey` must point at a live one.
				const reopenSet = {
					status: "open" as const,
					resolveReason: null,
					resolvedAt: null,
					reopenCount: Num.increment(prior.reopenCount),
					lastReopenedAt: nowMs,
					severity,
					lastObservedValue: evaluation.value,
					lastSampleCount: evaluation.sampleCount,
					lastTriggeredAt: nowMs,
					detectorKey: evaluation.detectorKey,
					fingerprintHash: evaluation.fingerprintHash,
					fingerprintsJson,
					updatedAt: nowMs,
				}
				const updated = yield* db.run(
					PG.update(AnomalyIncidents)
						.set(reopenSet)
						.where(($) => [$.orgId.eq(orgId), $.id.eq(prior.id), $.status.eq("resolved")])
						.returning("id"),
				)
				if (updated.length !== 0) {
					const runtime: IncidentRuntime = {
						row: { ...prior, ...reopenSet },
						entries,
					}
					txIncidentById.set(prior.id, runtime)
					if (prior.signalType === "error_spike") {
						txOpenSpikeByServiceEnv.set(
							attachKeyFor(prior.serviceName, prior.deploymentEnv),
							runtime,
						)
					}
					openBudget = Num.decrement(openBudget)
					txStats.incidentsReopened = Num.increment(txStats.incidentsReopened)

					return { state: "linked" as const, incidentId: prior.id }
				}
			}
		}

		// 3) New incident.

		if (openBudget <= 0) return { state: "deferred" as const }
		const incidentId = newIncidentId()
		const entries: IncidentFingerprintEntry[] =
			evaluation.fingerprintHash !== null
				? [
						{
							fingerprintHash: evaluation.fingerprintHash,
							errorIssueId,
							detectorKey: evaluation.detectorKey,
							openedValue: evaluation.value,
							lastValue: evaluation.value,
							severity: evaluation.severity,
							attachedAt: nowMs,
							resolvedAt: null,
						},
					]
				: []
		const insertValues = {
			id: incidentId,
			orgId,
			detectorKey: evaluation.detectorKey,
			signalType: evaluation.signalType,
			serviceName: evaluation.serviceName,
			deploymentEnv: evaluation.deploymentEnv,
			fingerprintHash: evaluation.fingerprintHash,
			errorIssueId,
			status: "open" as const,
			severity: evaluation.severity,
			openedValue: evaluation.value,
			baselineMedian: evaluation.baselineMedian,
			baselineSigma: evaluation.baselineSigma,
			thresholdValue: evaluation.threshold,
			lastObservedValue: evaluation.value,
			lastSampleCount: evaluation.sampleCount,
			firstTriggeredAt: nowMs,
			lastTriggeredAt: nowMs,
			triageStatus: "none" as const,
			dedupeKey: `${orgId}:${evaluation.detectorKey}`,
			fingerprintsJson: entries,
			reopenCount: 0,
			lastReopenedAt: null,
			createdAt: nowMs,
			updatedAt: nowMs,
		}
		// `anomaly_incidents_open_detector_idx` allows one open incident
		// per detector. The org claim is a bare TTL CAS, so a tick that
		// outruns ORG_LOCK_TTL_MS can overlap the next one and both can
		// reach here for the same detector; the loser must not create a
		// second incident or enqueue a second triage.
		const insertedIncident = yield* db.run(
			PG.insertInto(AnomalyIncidents).values(insertValues).onConflictDoNothing().returning("id"),
		)
		if (insertedIncident.length === 0) {
			yield* Effect.logWarning(
				"Skipped duplicate anomaly incident open: another tick won the race",
			).pipe(
				Effect.annotateLogs({
					orgId,
					detectorKey: evaluation.detectorKey,
				}),
			)

			return { state: "duplicate" as const }
		}
		const runtime: IncidentRuntime = {
			row: {
				...insertValues,
				resolvedAt: null,
				resolveReason: null,
			},
			entries,
		}
		txIncidentById.set(incidentId, runtime)
		if (evaluation.signalType === "error_spike") {
			txOpenSpikeByServiceEnv.set(
				attachKeyFor(evaluation.serviceName, evaluation.deploymentEnv),
				runtime,
			)
		}
		openBudget = Num.decrement(openBudget)
		txStats.incidentsOpened = Num.increment(txStats.incidentsOpened)
		// Defer AI auto-triage until after this transaction commits.
		pendingTriages.push({ incidentId, errorIssueId, evaluation })

		return { state: "linked" as const, incidentId }
	})
}

// Persist all incident transitions and detector-state writes for this org in one
// transaction so a mid-tick failure never leaves incidents and detector states diverged.
// All attempt state is cloned inside the transaction callback so contention retries start
// from the clean pre-transaction snapshot. AI triage enqueueing runs only after commit.
export const persistDecisions = Effect.fnUntraced(function* (
	dbExecute: AnomalyDbExecute,
	orgId: OrgId,
	nowMs: number,
	{ orderedDecisions, issueIdByFingerprint, incidentById, openSpikeByServiceEnv }: DetectorInputs,
) {
	const persisted: PersistedDecisions =
		orderedDecisions.length === 0
			? emptyPersisted()
			: yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							// Lock the org claim row through commit and verify this tick still
							// owns it so a retried transaction from an older tick cannot
							// overwrite observations committed by a newer tick.
							const [claimRow] = yield* db.run(
								PG.from(AnomalyDetectorSettings)
									.select("lastTickAt")
									.where(($) => [$.orgId.eq(orgId)])
									.forUpdate()
									.limit(1),
							)
							if (claimRow === undefined || claimRow.lastTickAt !== nowMs) {
								return emptyPersisted()
							}
							const txStats = emptyTxStats()
							const txIncidentById = new Map<string, IncidentRuntime>()
							const txOpenSpikeByServiceEnv = new Map<string, IncidentRuntime>()
							for (const [id, runtime] of incidentById) {
								txIncidentById.set(id, {
									row: runtime.row,
									entries: [...runtime.entries],
								})
							}
							for (const [key, runtime] of openSpikeByServiceEnv) {
								const cloned = txIncidentById.get(runtime.row.id)
								if (cloned !== undefined) txOpenSpikeByServiceEnv.set(key, cloned)
							}
							const detectorStateWrites = MutableHashMap.empty<
								string,
								AnomalyDetectorStateRow
							>()
							const pendingTriages: PendingTriage[] = []

							const openIncident = makeIncidentOpener({
								db,
								orgId,
								nowMs,
								txIncidentById,
								txOpenSpikeByServiceEnv,
								issueIdByFingerprint,
								txStats,
								pendingTriages,
							})
							yield* Effect.forEach(
								orderedDecisions,
								Effect.fnUntraced(function* (decision) {
									const { evaluation } = decision
									const transition = decision.transition

									let openIncidentId = decision.state?.openIncidentId ?? null
									// Epoch ms, as stored; the reopen-window arithmetic below reads it directly.
									let lastResolvedAt = decision.state?.lastResolvedAt ?? null
									let lastIncidentId = decision.state?.lastIncidentId ?? null

									if (transition === "open") {
										const result = yield* openIncident(
											evaluation,
											lastIncidentId,
											lastResolvedAt,
										)
										// A duplicate must leave the winning tick's detector state alone. A deferred
										// opening still records the breach counters so a later tick can open it.
										if (result.state === "duplicate") return
										if (result.state === "linked") {
											openIncidentId = result.incidentId
											lastIncidentId = result.incidentId
										}
									} else if (transition === "continue" && openIncidentId !== null) {
										const incidentId = openIncidentId
										const runtime = txIncidentById.get(incidentId)
										if (runtime !== undefined && evaluation.fingerprintHash !== null) {
											const fingerprintHash = evaluation.fingerprintHash
											const existing = Arr.findFirst(
												runtime.entries,
												(e) => e.fingerprintHash === fingerprintHash,
											)
											runtime.entries = upsertFingerprintEntry(runtime.entries, {
												fingerprintHash,
												errorIssueId:
													Option.getOrNull(
														Option.flatMapNullishOr(
															existing,
															(e) => e.errorIssueId,
														),
													) ??
													issueIdByFingerprint.get(fingerprintHash) ??
													null,
												detectorKey: evaluation.detectorKey,
												openedValue: Option.match(existing, {
													onNone: () => evaluation.value,
													onSome: (e) => e.openedValue,
												}),
												lastValue: evaluation.value,
												severity: evaluation.severity,
												attachedAt: Option.match(existing, {
													onNone: () => nowMs,
													onSome: (e) => e.attachedAt,
												}),
												resolvedAt: null,
											})
										}
										const severity =
											runtime !== undefined && runtime.entries.length > 0
												? headlineSeverity(runtime.entries, evaluation.severity)
												: evaluation.severity
										const fingerprintsJson = runtime?.entries
										// Only the primary series moves the headline value; an attached
										// fingerprint still bumps lastTriggeredAt (and severity) so the
										// no-data sweep can't resolve a still-firing shared incident.
										const isPrimary =
											runtime === undefined ||
											runtime.row.detectorKey === evaluation.detectorKey
										const continueSet = isPrimary
											? {
													lastObservedValue: evaluation.value,
													lastSampleCount: evaluation.sampleCount,
													severity,
													lastTriggeredAt: nowMs,
													updatedAt: nowMs,
													...Option.match(
														Option.fromUndefinedOr(fingerprintsJson),
														{
															onNone: () => undefined,
															onSome: (fingerprintsJson) => ({
																fingerprintsJson,
															}),
														},
													),
												}
											: {
													severity,
													lastTriggeredAt: nowMs,
													updatedAt: nowMs,
													...Option.match(
														Option.fromUndefinedOr(fingerprintsJson),
														{
															onNone: () => undefined,
															onSome: (fingerprintsJson) => ({
																fingerprintsJson,
															}),
														},
													),
												}
										const updated = yield* db.run(
											PG.update(AnomalyIncidents)
												.set(continueSet)
												.where(($) => [
													$.orgId.eq(orgId),
													$.id.eq(incidentId),
													// Guard against a manual resolve landing between the
													// state read and this update — never "continue" a
													// resolved incident.
													$.status.eq("open"),
												])
												.returning("id"),
										)
										if (updated.length === 0) {
											// Externally resolved (manual resolve raced the tick): drop the
											// pointer and start the cooldown locally so the state upsert
											// below doesn't re-point at the resolved incident.
											openIncidentId = null
											lastResolvedAt = nowMs
											lastIncidentId = incidentId
											txIncidentById.delete(incidentId)
										} else {
											if (runtime !== undefined) {
												runtime.row = { ...runtime.row, ...continueSet }
											}
											lastIncidentId = incidentId
											txStats.incidentsContinued = Num.increment(
												txStats.incidentsContinued,
											)
										}
									} else if (
										transition === "noop" &&
										evaluation.status === "healthy" &&
										openIncidentId !== null
									) {
										const incidentId = openIncidentId
										const runtime = txIncidentById.get(incidentId)
										if (runtime !== undefined && evaluation.fingerprintHash !== null) {
											const existing = Arr.findFirst(
												runtime.entries,
												(entry) =>
													entry.fingerprintHash === evaluation.fingerprintHash,
											)
											if (Option.isSome(existing)) {
												runtime.entries = upsertFingerprintEntry(runtime.entries, {
													...existing.value,
													lastValue: evaluation.value,
												})
											}
										}
										const isPrimary =
											runtime === undefined ||
											runtime.row.detectorKey === evaluation.detectorKey
										const recoverySet = {
											updatedAt: nowMs,
											...(isPrimary
												? {
														lastObservedValue: evaluation.value,
														lastSampleCount: evaluation.sampleCount,
													}
												: undefined),
											...(runtime !== undefined && runtime.entries.length > 0
												? { fingerprintsJson: runtime.entries }
												: undefined),
										}
										const updated = yield* db.run(
											PG.update(AnomalyIncidents)
												.set(recoverySet)
												.where(($) => [
													$.orgId.eq(orgId),
													$.id.eq(incidentId),
													$.status.eq("open"),
												])
												.returning("id"),
										)
										if (updated.length === 0) {
											openIncidentId = null
											lastResolvedAt = nowMs
											lastIncidentId = incidentId
											txIncidentById.delete(incidentId)
										} else if (runtime !== undefined) {
											runtime.row = { ...runtime.row, ...recoverySet }
										}
									} else if (transition === "resolve" && openIncidentId !== null) {
										const incidentId = openIncidentId
										const runtime = txIncidentById.get(incidentId)
										if (runtime !== undefined && evaluation.fingerprintHash !== null) {
											const existing = Arr.findFirst(
												runtime.entries,
												(entry) =>
													entry.fingerprintHash === evaluation.fingerprintHash,
											)
											if (Option.isSome(existing)) {
												runtime.entries = upsertFingerprintEntry(runtime.entries, {
													...existing.value,
													lastValue: evaluation.value,
												})
											}
											runtime.entries = markFingerprintResolved(
												runtime.entries,
												evaluation.fingerprintHash,
												nowMs,
											)
										}
										const isPrimary =
											runtime === undefined ||
											runtime.row.detectorKey === evaluation.detectorKey
										// Refcount: a consolidated incident only resolves once no other
										// series still points at it.
										//
										// These rows are pre-tick truth. Detector-state writes are buffered
										// until `flushDetectorStates` runs after this loop, so a sibling that
										// already recovered earlier in this same pass still reads as pointing
										// here — and two siblings recovering in one tick would each see the
										// other and neither would close the incident. `effectiveOtherStates`
										// overlays the buffered writes to fix that, which is also why there is
										// no `LIMIT 1`: the one row it returned could be the very row the
										// overlay removes, hiding a genuinely live sibling behind it.
										const persistedOtherStates = yield* db.run(
											PG.from(AnomalyDetectorStates)
												// lastSampleCount is carried so the promotion below can write the
												// incident's `last_sample_count` from the promoted series' own count.
												.select("detectorKey", "fingerprintHash", "lastSampleCount")
												.where(($) => [
													$.orgId.eq(orgId),
													$.openIncidentId.eq(incidentId),
													$.detectorKey.neq(evaluation.detectorKey),
												]),
										)
										const otherStates = effectiveOtherStates({
											persisted: persistedOtherStates,
											pending: Arr.map(
												Arr.fromIterable(detectorStateWrites),
												([, row]) => row,
											),
											currentDetectorKey: evaluation.detectorKey,
											incidentId,
										})
										const [nextState] = otherStates
										let keepPointer = false
										if (nextState === undefined) {
											// A lost race leaves the row to its winner: a manual resolve drops the pointer, an
											// overlapping tick that kept it firing (continue or reopen) keeps it.
											const resolved = yield* resolveOpenIncident(
												db,
												orgId,
												incidentId,
												{
													resolveReason: "returned_to_baseline",
													resolvedAt: nowMs,
													...(isPrimary
														? {
																lastObservedValue: evaluation.value,
																lastSampleCount: evaluation.sampleCount,
															}
														: undefined),
													updatedAt: nowMs,
													...(runtime !== undefined && runtime.entries.length > 0
														? { fingerprintsJson: runtime.entries }
														: undefined),
												},
												runtime === undefined
													? {}
													: {
															reopenCount: runtime.row.reopenCount,
															triggeredBefore: Num.increment(
																runtime.row.lastTriggeredAt,
															),
														},
											)
											if (resolved) {
												txStats.incidentsResolved = Num.increment(
													txStats.incidentsResolved,
												)
											} else {
												const current = yield* db.run(
													PG.from(AnomalyIncidents)
														.select("status")
														.where(($) => [
															$.orgId.eq(orgId),
															$.id.eq(incidentId),
														])
														.limit(1),
												)
												keepPointer = current[0]?.status === "open"
											}
											// Still open means it stays this tick's attach target too.
											if (!keepPointer) {
												txIncidentById.delete(incidentId)
												if (
													runtime !== undefined &&
													runtime.row.signalType === "error_spike"
												) {
													const attachKey = attachKeyFor(
														runtime.row.serviceName,
														runtime.row.deploymentEnv,
													)
													if (txOpenSpikeByServiceEnv.get(attachKey) === runtime) {
														txOpenSpikeByServiceEnv.delete(attachKey)
													}
												}
											}
										} else {
											// Other fingerprints are still firing: the incident stays open.
											// If the departing series was the primary, promote a remaining
											// one — `detectorKey` must always point at a live series for the
											// continue branch and manual resolve to find it.
											const next = nextState
											const nextEntry =
												next.fingerprintHash === null || runtime === undefined
													? Option.none<IncidentFingerprintEntry>()
													: Arr.findFirst(
															runtime.entries,
															(entry) =>
																entry.fingerprintHash ===
																next.fingerprintHash,
														)
											const detachSet = {
												updatedAt: nowMs,
												...(runtime !== undefined && runtime.entries.length > 0
													? {
															fingerprintsJson: runtime.entries,
															severity: headlineSeverity(
																runtime.entries,
																runtime.row.severity,
															),
														}
													: undefined),
												...(isPrimary
													? {
															detectorKey: next.detectorKey,
															fingerprintHash: next.fingerprintHash,
															...(Option.isSome(nextEntry)
																? {
																		lastObservedValue:
																			nextEntry.value.lastValue,
																		// The count comes from the promoted series' state row, not
																		// from the fingerprint entry: entries carry only a value.
																		lastSampleCount:
																			next.lastSampleCount ?? 0,
																	}
																: undefined),
														}
													: undefined),
											}
											yield* db.run(
												PG.update(AnomalyIncidents)
													.set(detachSet)
													.where(($) => [
														$.orgId.eq(orgId),
														$.id.eq(incidentId),
														$.status.eq("open"),
													]),
											)
											if (runtime !== undefined) {
												runtime.row = { ...runtime.row, ...detachSet }
											}
										}
										if (!keepPointer) {
											openIncidentId = null
											lastResolvedAt = nowMs
										}
										lastIncidentId = incidentId
									}

									MutableHashMap.set(detectorStateWrites, evaluation.detectorKey, {
										orgId,
										detectorKey: evaluation.detectorKey,
										signalType: evaluation.signalType,
										serviceName: evaluation.serviceName,
										deploymentEnv: evaluation.deploymentEnv,
										fingerprintHash: evaluation.fingerprintHash,
										consecutiveBreaches: decision.consecutiveBreaches,
										consecutiveHealthy: decision.consecutiveHealthy,
										lastStatus: evaluation.status,
										lastValue: evaluation.value,
										baselineMedian: evaluation.baselineMedian,
										lastSampleCount: evaluation.sampleCount,
										lastEvaluatedAt: nowMs,
										openIncidentId,
										lastResolvedAt,
										lastIncidentId,
										updatedAt: nowMs,
									})
								}),
								{ discard: true },
							)

							yield* flushDetectorStates(db, detectorStateWrites)
							return { txStats, pendingTriages }
						}),
					),
				)

	return persisted
})
