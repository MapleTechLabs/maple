/**
 * Postgres persistence for the security-audit engine. `forOrg(orgId)` gives the engine's
 * `AuditStore` for one org plus the run lifecycle and readers the host and API need. Every query
 * filters by that org, so a store for one org cannot read or write another's runs.
 */
import type { OrgId } from "@maple/primitives"
import type { SecurityAuditRunId } from "@maple/domain/security-audit"
import {
	SecurityAuditEvents,
	SecurityAuditFindings,
	SecurityAuditOrgSettings,
	SecurityAuditRunFindings,
	SecurityAuditRuns,
	SecurityAuditTargets,
	SecurityAuditUnits,
	VcsRepositories,
} from "@maple/db/tables"
import type { MapleDb } from "@maple/db/client"
import {
	AuditStore,
	AuditStoreError,
	type AuditEvent,
	type AuditStoreApi,
	type EstimatedSeverity,
	type Finding,
} from "@maple/security-audit/store"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Array as Arr, Clock, Context, Effect, Layer, Number as Num, Option, String as Str } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import {
	decodeRunId,
	firstOrFail,
	lenientRuns,
	runNotFound,
	SecurityAuditRunInProgress,
	SecurityAuditTargetDisabled,
	SecurityAuditTargetExists,
	selectRuns,
	toStoreError,
	toTargetId,
	type SecurityAuditOrgStore,
	type SecurityAuditStoreApi,
} from "./security-audit-views"
import { makeAuditHistory } from "./security-audit-history"
import {
	abandonStaleRun,
	failedAttemptAgentId,
	interruptedOutcome,
	lockOpenRun,
	makeAuditSpend,
	reconcileRunCosts,
	rollupRunUsage,
	STALE_RUN_MS,
} from "./security-audit-spend"

export {
	failedAttemptAgentId,
	SecurityAuditRunInProgress,
	SecurityAuditTargetDisabled,
	SecurityAuditTargetExists,
}
export {
	securityAuditEventView,
	securityAuditFindingView,
	securityAuditRunView,
	securityAuditTargetView,
	securityAuditUnitView,
	type ConnectedRepository,
	type CreateTargetInput,
	type FinishRunOutcome,
	type OrgReservation,
	type OrgSpendCheck,
	type RunUsage,
	type SaveSettingsInput,
	type SecurityAuditEventRecord,
	type SecurityAuditActiveAgent,
	type SecurityAuditLiveUsage,
	type SecurityAuditOrgStore,
	type SecurityAuditRunFindingCounts,
	type SecurityAuditRunFindingView,
	type SecurityAuditStoreApi,
	type SecurityAuditTriage,
	type SecurityAuditUnitSummary,
	type StartRunInput,
	type UnitSummaryFields,
} from "./security-audit-views"

/** Ledger units per insert: 7 binds each keeps one statement far under Postgres's 65,535. */
const LEDGER_INSERT_CHUNK = 500

/** SHA-256 of `text` as lowercase hex, through Web Crypto so it runs in Workers and Node. */
const sha256Hex = (text: string) =>
	Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).pipe(
		Effect.map((digest) =>
			Arr.join(
				Array.from(new Uint8Array(digest), (byte) => Str.padStart(2, "0")(byte.toString(16))),
				"",
			),
		),
	)

/**
 * A replayed workflow step records the same event again; its id is derived from the run and the
 * event's identity so the second insert is a no-op.
 */
const eventId = (runId: SecurityAuditRunId, event: AuditEvent) =>
	Effect.gen(function* () {
		const key =
			event._tag === "Agent"
				? `agent:${event.agentId}:${event.outcome}`
				: event._tag === "Phase"
					? `phase:${event.phase}`
					: yield* Effect.map(sha256Hex(event.message), (hex) => `note:${Str.slice(0, 32)(hex)}`)
		return yield* sha256Hex(`${runId}:${key}`)
	})

const overallSeverity = (finding: Finding) =>
	finding.verdict === "confirmed" ? finding.severity.overall_severity : null

/** A needs_validation lead's estimated severity; null for every other verdict. */
const estimatedSeverity = (finding: Finding, estimates: ReadonlyMap<string, EstimatedSeverity>) =>
	finding.verdict === "needs_validation"
		? (estimates.get(finding.fingerprint)?.overall_severity ?? null)
		: null

/** The stored row for one engine event; its id makes a replayed insert a no-op. */
const eventRow = (orgId: OrgId, runId: SecurityAuditRunId, event: AuditEvent) =>
	Effect.gen(function* () {
		const at = yield* Clock.currentTimeMillis
		const id = yield* eventId(runId, event)
		const base = { id, runId, orgId, at, kind: event._tag }
		const row: PG.InsertRowOf<typeof SecurityAuditEvents> =
			event._tag === "Agent"
				? {
						...base,
						role: event.role,
						agentId: event.agentId,
						outcome: event.outcome,
						detail: {
							message: event.message ?? null,
							phase: null,
							detail: null,
							costUsd: event.usage?.costUsd ?? null,
						},
						inputTokens: event.usage?.inputTokens ?? null,
						outputTokens: event.usage?.outputTokens ?? null,
					}
				: {
						...base,
						role: null,
						agentId: null,
						outcome: null,
						detail:
							event._tag === "Phase"
								? {
										message: null,
										phase: event.phase,
										detail: event.detail,
										costUsd: null,
										...Option.match(Option.fromUndefinedOr(event.total), {
											onNone: () => undefined,
											onSome: (total) => ({ total }),
										}),
									}
								: { message: event.message, phase: null, detail: null, costUsd: null },
						inputTokens: null,
						outputTokens: null,
					}
		return row
	})

const insertEvent = (db: MapleDb, row: PG.InsertRowOf<typeof SecurityAuditEvents>) =>
	db.run(
		PG.insertInto(SecurityAuditEvents)
			.values(row)
			.onConflictDoNothing({ target: ["id"] }),
	)

export class SecurityAuditStore extends Context.Service<SecurityAuditStore, SecurityAuditStoreApi>()(
	"@maple/backend/services/security-audit/SecurityAuditStore",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const dbExecute = makeDbExecute(database, "SecurityAuditStore", toStoreError)
			const random = yield* SecureRandom.SecureRandom
			const newTargetId = Effect.map(random.uuidV4(), toTargetId)
			const newRunId = Effect.flatMap(random.uuidV4(), decodeRunId)

			const forOrg = (orgId: OrgId): SecurityAuditOrgStore => {
				const history = makeAuditHistory(orgId, dbExecute)
				/** Updates the org's run while it is unfinished; fails when no such run exists. */
				const updateOpenRun = (
					runId: SecurityAuditRunId,
					values: PG.UpdateSetOf<typeof SecurityAuditRuns>,
					write: string,
				) =>
					dbExecute((db) =>
						db.transaction(
							Effect.gen(function* () {
								const open = yield* lockOpenRun(db, orgId, runId, write)
								if (Option.isNone(open)) return
								yield* db.run(
									PG.update(SecurityAuditRuns)
										.set(values)
										.where(($) => [$.orgId.eq(orgId), $.id.eq(runId)]),
								)
							}),
						),
					)

				const saveMetadata: AuditStoreApi["saveMetadata"] = Effect.fn(
					"SecurityAuditStore.saveMetadata",
				)(function* (metadata) {
					const runId = yield* decodeRunId(metadata.run_id)
					yield* updateOpenRun(
						runId,
						{
							metadata,
							sourceRef: metadata.source_ref,
							profile: metadata.profile,
							scopePaths: metadata.scope_paths,
							budget: metadata.budget,
							// `status` is the row's lifecycle, settled by finishRun; the engine's stays in metadata.
						},
						"metadata",
					)
				})

				const saveArchitecture: AuditStoreApi["saveArchitecture"] = Effect.fn(
					"SecurityAuditStore.saveArchitecture",
				)(function* (rawRunId, architectureMd) {
					const runId = yield* decodeRunId(rawRunId)
					yield* updateOpenRun(runId, { architectureMd }, "architecture")
				})

				const saveReports: AuditStoreApi["saveReports"] = Effect.fn("SecurityAuditStore.saveReports")(
					function* (rawRunId, reports) {
						const runId = yield* decodeRunId(rawRunId)
						yield* updateOpenRun(runId, { reports }, "reports")
					},
				)

				const saveLedger: AuditStoreApi["saveLedger"] = Effect.fn("SecurityAuditStore.saveLedger")(
					function* (rawRunId, ledger) {
						const runId = yield* decodeRunId(rawRunId)
						yield* dbExecute((db) =>
							db.transaction(
								Effect.gen(function* () {
									const open = yield* lockOpenRun(db, orgId, runId, "ledger")
									if (Option.isNone(open)) return
									yield* db.run(
										PG.deleteFrom(SecurityAuditUnits).where(($) => [
											$.orgId.eq(orgId),
											$.runId.eq(runId),
										]),
									)
									yield* Effect.forEach(
										Arr.chunksOf(ledger, LEDGER_INSERT_CHUNK),
										(chunk) =>
											db.run(
												PG.insertInto(SecurityAuditUnits).values(
													Arr.map(chunk, (unit) => ({
														runId,
														coverageId: unit.coverage_id,
														orgId,
														status: unit.status,
														wave: unit.wave,
														agentId: unit.agent_id,
														unit,
													})),
												),
											),
										{ discard: true },
									)
								}),
							),
						)
					},
				)

				/**
				 * Replaces the run's findings, then folds them into the target's lifecycle rows: a new
				 * fingerprint opens, a `fixed` one regresses to open, dismissed and accepted stay put.
				 * Lifecycle rows this run created that its latest save dropped are removed again while
				 * still open; a triaged one (dismissed, accepted) stays.
				 */
				const saveFindings: AuditStoreApi["saveFindings"] = Effect.fn(
					"SecurityAuditStore.saveFindings",
				)(function* (rawRunId, findings, estimates) {
					const runId = yield* decodeRunId(rawRunId)
					const now = yield* Clock.currentTimeMillis
					// One row per fingerprint; a repeated one keeps its last record.
					const unique = Array.from(
						new Map(Arr.map(findings, (f): [string, Finding] => [f.fingerprint, f])).values(),
					)
					const fingerprints = Arr.map(unique, (f) => f.fingerprint)
					yield* dbExecute((db) =>
						db.transaction(
							Effect.gen(function* () {
								const open = yield* lockOpenRun(db, orgId, runId, "findings")
								if (Option.isNone(open)) return
								const run = open.value
								yield* db.run(
									PG.deleteFrom(SecurityAuditRunFindings).where(($) => [
										$.orgId.eq(orgId),
										$.runId.eq(runId),
									]),
								)
								yield* db.run(
									PG.deleteFrom(SecurityAuditFindings).where(($) => [
										$.orgId.eq(orgId),
										$.targetId.eq(run.targetId),
										$.firstSeenRunId.eq(runId),
										$.lastSeenRunId.eq(runId),
										$.fingerprint.notIn(...fingerprints),
										$.status.eq("open"),
										$.statusChangedAt.isNull(),
									]),
								)
								if (!Arr.isReadonlyArrayNonEmpty(unique)) return
								yield* db.run(
									PG.insertInto(SecurityAuditRunFindings).values(
										Arr.map(unique, (finding) => ({
											runId,
											fingerprint: finding.fingerprint,
											orgId,
											verdict: finding.verdict,
											overallSeverity: overallSeverity(finding),
											estimatedSeverity: estimatedSeverity(finding, estimates),
											record: finding,
										})),
									),
								)
								const findingRows = yield* Effect.forEach(unique, (finding) =>
									Effect.map(random.uuidV4(), (id) => ({
										id,
										orgId,
										targetId: run.targetId,
										fingerprint: finding.fingerprint,
										verdict: finding.verdict,
										overallSeverity: overallSeverity(finding),
										estimatedSeverity: estimatedSeverity(finding, estimates),
										record: finding,
										status: "open" as const,
										firstSeenRunId: runId,
										lastSeenRunId: runId,
										firstSeenRef: run.sourceRef,
										lastSeenRef: run.sourceRef,
										fixedRunId: null,
										createdAt: now,
										updatedAt: now,
									})),
								)
								yield* db.run(
									PG.insertInto(SecurityAuditFindings)
										.values(findingRows)
										.onConflictDoUpdate({
											target: ["targetId", "fingerprint"],
											set: ($, excluded) => ({
												verdict: excluded.verdict,
												overallSeverity: excluded.overallSeverity,
												estimatedSeverity: excluded.estimatedSeverity,
												record: excluded.record,
												lastSeenRunId: excluded.lastSeenRunId,
												lastSeenRef: excluded.lastSeenRef,
												updatedAt: excluded.updatedAt,
												status: PG.caseWhen(
													[
														[
															$.status.eq("fixed"),
															PG.typedValue(
																SecurityAuditFindings.columns.status,
																"open",
															),
														],
													],
													$.status,
												),
												fixedRunId: PG.caseWhen(
													[
														[
															$.status.eq("fixed"),
															PG.typedValue(
																SecurityAuditFindings.columns.fixedRunId,
																null,
															),
														],
													],
													$.fixedRunId,
												),
											}),
											where: ($) => $.orgId.eq(orgId),
										}),
								)
							}),
						),
					)
				})

				const recordEvent: AuditStoreApi["recordEvent"] = Effect.fn("SecurityAuditStore.recordEvent")(
					function* (rawRunId, event) {
						const runId = yield* decodeRunId(rawRunId)
						const row = yield* eventRow(orgId, runId, event)
						yield* dbExecute((db) =>
							db.transaction(
								Effect.gen(function* () {
									const open = yield* lockOpenRun(db, orgId, runId, "event")
									if (Option.isNone(open)) return
									yield* insertEvent(db, row)
								}),
							),
						)
					},
				)

				const createTarget: SecurityAuditOrgStore["createTarget"] = Effect.fn(
					"SecurityAuditStore.createTarget",
				)(function* (input) {
					const now = yield* Clock.currentTimeMillis
					const id = yield* newTargetId
					// A repository reference must be this org's: never another tenant's connected repository.
					const repositoryId = input.vcsRepositoryId
					if (repositoryId !== undefined) {
						const owned = yield* dbExecute((db) =>
							db.run(
								PG.from(VcsRepositories)
									.select("id")
									.where(($) => [$.orgId.eq(orgId), $.id.eq(repositoryId)])
									.limit(1),
							),
						)
						if (owned.length === 0) {
							return yield* new AuditStoreError({
								message: "Repository is not connected to this org",
							})
						}
					}
					const rows = yield* dbExecute((db) =>
						db.run(
							PG.insertInto(SecurityAuditTargets)
								.values({
									id,
									orgId,
									repository: input.repository,
									vcsRepositoryId: input.vcsRepositoryId ?? null,
									branch: input.branch,
									enabled: true,
									profile: input.profile ?? "deep",
									scopePaths: input.scopePaths ?? [],
									sliceIntervalHours: input.sliceIntervalHours ?? null,
									revalidateOnPush: input.revalidateOnPush ?? false,
									budgetPerRun: null,
									monthlyInvocationBudget: null,
									discoveryModel: input.discoveryModel ?? null,
									validationModel: input.validationModel ?? null,
									createdBy: input.createdBy,
									createdAt: now,
									updatedAt: now,
								})
								.onConflictDoNothing({ target: ["orgId", "repository", "branch"] })
								.returning(),
						),
					)
					if (rows[0] === undefined) {
						return yield* new SecurityAuditTargetExists({
							message: `${input.repository}@${input.branch} is already an audit target`,
							repository: input.repository,
							branch: input.branch,
						})
					}
					return rows[0]
				})

				const findConnectedRepository: SecurityAuditOrgStore["findConnectedRepository"] = Effect.fn(
					"SecurityAuditStore.findConnectedRepository",
				)(function* (repository) {
					const rows = yield* dbExecute((db) =>
						db.run(
							PG.from(VcsRepositories)
								.select("id", "fullName")
								.where(($) => [
									$.orgId.eq(orgId),
									// The sandbox clones through the GitHub App: no other provider can be audited.
									$.provider.eq("github"),
									$.status.eq("active"),
									PG.lower($.fullName).eq(Str.toLowerCase(repository)),
								])
								.limit(1),
						),
					)
					return Option.fromUndefinedOr(rows[0])
				})

				const startRun: SecurityAuditOrgStore["startRun"] = Effect.fn("SecurityAuditStore.startRun")(
					function* (input) {
						const now = yield* Clock.currentTimeMillis
						const runId = input.runId ?? (yield* newRunId)
						const inProgress = new SecurityAuditRunInProgress({
							message: `Security audit target ${input.targetId} already has a run in progress`,
							targetId: input.targetId,
						})
						return yield* dbExecute((db) =>
							db.transaction(
								Effect.gen(function* () {
									const readRun = db
										.run(
											selectRuns()
												.where(($) => [$.orgId.eq(orgId), $.id.eq(runId)])
												.limit(1),
										)
										.pipe(Effect.flatMap(lenientRuns))
									// Starting the same id again is a no-op, even while it runs.
									const existing = yield* readRun
									if (existing[0] !== undefined) return existing[0]

									const targets = yield* db.run(
										PG.from(SecurityAuditTargets)
											.select("profile", "scopePaths", "budgetPerRun", "enabled")
											.where(($) => [$.orgId.eq(orgId), $.id.eq(input.targetId)])
											.limit(1),
									)
									const target = yield* firstOrFail(
										targets,
										`Security audit target ${input.targetId} not found`,
									)
									if (!target.enabled) {
										return yield* new SecurityAuditTargetDisabled({
											message: `Security audit target ${input.targetId} is disabled`,
											targetId: input.targetId,
										})
									}
									// A run with no activity for longer than any agent lasts is abandoned (an
									// externally terminated instance, a lost settle): it must not block the target.
									const old = yield* db.run(
										PG.from(SecurityAuditRuns)
											.select("id")
											.where(($) => [
												$.orgId.eq(orgId),
												$.targetId.eq(input.targetId),
												$.finishedAt.isNull(),
												$.startedAt.lt(Num.subtract(now, STALE_RUN_MS)),
											]),
									)
									const abandoned = yield* Effect.filter(old, (run) =>
										db
											.run(
												PG.from(SecurityAuditEvents)
													.select("id")
													.where(($) => [
														$.orgId.eq(orgId),
														$.runId.eq(run.id),
														$.at.gte(Num.subtract(now, STALE_RUN_MS)),
													])
													.limit(1),
											)
											.pipe(Effect.map((recent) => recent.length === 0)),
									)
									if (Arr.isReadonlyArrayNonEmpty(abandoned)) {
										yield* Effect.forEach(
											abandoned,
											(run) => abandonStaleRun(db, orgId, run.id, now),
											{ discard: true },
										)
									}
									const running = yield* db.run(
										PG.from(SecurityAuditRuns)
											.select("id")
											.where(($) => [
												$.orgId.eq(orgId),
												$.targetId.eq(input.targetId),
												$.finishedAt.isNull(),
											])
											.limit(1),
									)
									if (running.length > 0) return yield* inProgress
									// No conflict target: a concurrent start losing on the one-running index
									// inserts nothing, and is told so below rather than failing as a 5xx.
									yield* db.run(
										PG.insertInto(SecurityAuditRuns)
											.values({
												id: runId,
												orgId,
												targetId: input.targetId,
												kind: input.kind,
												sourceRef: input.sourceRef,
												profile: input.profile ?? target.profile,
												scopePaths: input.scopePaths ?? target.scopePaths,
												budget:
													input.budget === undefined
														? target.budgetPerRun
														: input.budget,
												discoveryModel: input.discoveryModel ?? null,
												validationModel: input.validationModel ?? null,
												metadata: null,
												status: "in_progress",
												workflowInstanceId: input.workflowInstanceId ?? null,
												startedAt: now,
											})
											.onConflictDoNothing(),
									)
									const inserted = yield* readRun
									if (inserted[0] !== undefined) return inserted[0]
									const raced = yield* db.run(
										PG.from(SecurityAuditRuns)
											.select("id")
											.where(($) => [
												$.orgId.eq(orgId),
												$.targetId.eq(input.targetId),
												$.finishedAt.isNull(),
											])
											.limit(1),
									)
									if (raced.length > 0) return yield* inProgress
									return yield* new AuditStoreError({
										message: `Security audit run ${runId} belongs to another org`,
									})
								}),
							),
						)
					},
				)

				const latestPriorRun: SecurityAuditOrgStore["latestPriorRun"] = Effect.fn(
					"SecurityAuditStore.latestPriorRun",
				)(function* (targetId) {
					const latest = (pick: "whole_target" | "any_scope" | "interrupted") =>
						dbExecute((db) =>
							db.run(
								selectRuns()
									.where(($) => [
										$.orgId.eq(orgId),
										$.targetId.eq(targetId),
										$.status.in_("complete", "incomplete"),
										$.finishedAt.isNotNull(),
										// A cancelled run's ledger and findings are partial and never stand in for the
										// target's state; one that stopped before its reports does only for want of better.
										PG.or(
											$.incompleteReason.isNull(),
											$.incompleteReason.neq("cancelled"),
										),
										$.metadata.isNotNull(),
										pick === "interrupted" ? undefined : $.reports.isNotNull(),
										PG.inSubquery(
											$.id,
											PG.from(SecurityAuditUnits)
												.select("runId")
												.where(($unit) => [$unit.orgId.eq(orgId)]),
										),
										pick === "whole_target" ? $.scopePaths.eq([]) : undefined,
									])
									.orderBy(($) => [[$.startedAt, "desc"]])
									.limit(1),
							),
						).pipe(Effect.flatMap(lenientRuns), Effect.map(Arr.head))
					const whole = yield* latest("whole_target")
					if (Option.isSome(whole)) return whole
					const scoped = yield* latest("any_scope")
					return Option.isSome(scoped) ? scoped : yield* latest("interrupted")
				})

				const finishRun: SecurityAuditOrgStore["finishRun"] = Effect.fn(
					"SecurityAuditStore.finishRun",
				)(function* (rawRunId, outcome) {
					const runId = yield* decodeRunId(rawRunId)
					const now = yield* Clock.currentTimeMillis
					const result = yield* dbExecute((db) =>
						db.transaction(
							Effect.gen(function* () {
								// Lock the run row so concurrent recordFailedAttemptCost / cancelRun / settle
								// serialize cleanly and existing failed-attempt rows are accounted for atomically.
								const rows = yield* db.run(
									PG.from(SecurityAuditRuns)
										.select(($) => ({
											status: $.status,
											finishedAt: $.finishedAt,
											costUsd: $.costUsd,
											invocationsSpent: $.invocationsSpent,
											inputTokens: $.inputTokens,
											outputTokens: $.outputTokens,
										}))
										.where(($) => [$.orgId.eq(orgId), $.id.eq(runId)])
										.limit(1)
										.forUpdate(),
								)
								const existing = rows[0]
								if (existing === undefined) return { _tag: "missing" as const }
								if (existing.finishedAt !== null) {
									return { _tag: "already_finished" as const, status: existing.status }
								}
								// The last agent has no later admission to price it: settling does, so the month counts it.
								yield* reconcileRunCosts(db, orgId, runId)
								const usageAlreadySet =
									existing.costUsd !== null ||
									existing.invocationsSpent > 0 ||
									existing.inputTokens > 0 ||
									existing.outputTokens > 0
								// Error finalization skips settle, so roll up recorded failed-attempt and agent
								// spend under the same run lock; preserve usage already written by setUsage.
								const died = outcome.status === "failed" || outcome.status === "interrupted"
								const errorUsage =
									!died || existing.costUsd !== null
										? undefined
										: yield* rollupRunUsage(db, orgId, runId)
								const ending =
									outcome.status === "interrupted"
										? yield* interruptedOutcome(db, orgId, runId, outcome.error)
										: {
												status: outcome.status,
												incompleteReason:
													outcome.status === "incomplete" ? outcome.reason : null,
												error: outcome.status === "failed" ? outcome.error : null,
											}
								yield* db.run(
									PG.update(SecurityAuditRuns)
										.set({
											...ending,
											finishedAt: now,
											...(errorUsage === undefined || !errorUsage.hasRecords
												? undefined
												: usageAlreadySet
													? Option.match(
															Option.fromUndefinedOr(errorUsage.costUsd),
															{
																onNone: () => undefined,
																onSome: (costUsd) => ({ costUsd }),
															},
														)
													: {
															invocationsSpent: errorUsage.invocationsSpent,
															inputTokens: errorUsage.inputTokens,
															outputTokens: errorUsage.outputTokens,
															...Option.match(
																Option.fromUndefinedOr(errorUsage.costUsd),
																{
																	onNone: () => undefined,
																	onSome: (costUsd) => ({ costUsd }),
																},
															),
														}),
										})
										.where(($) => [$.orgId.eq(orgId), $.id.eq(runId)]),
								)
								return { _tag: "settled" as const }
							}),
						),
					)
					if (result._tag === "missing") return yield* runNotFound(runId)
					if (result._tag === "already_finished") {
						yield* Effect.logInfo("Security audit run already finished; outcome kept").pipe(
							Effect.annotateLogs({
								runId,
								kept: result.status,
								attempted: outcome.status,
							}),
						)
					}
				})

				const cancelRun: SecurityAuditOrgStore["cancelRun"] = Effect.fn(
					"SecurityAuditStore.cancelRun",
				)(function* (rawRunId, actor) {
					const runId = yield* decodeRunId(rawRunId)
					const now = yield* Clock.currentTimeMillis
					const event = yield* eventRow(orgId, runId, {
						_tag: "Note",
						message: `Run cancelled by ${actor}`,
					})
					const cancelled = yield* dbExecute((db) =>
						db.transaction(
							Effect.gen(function* () {
								const rows = yield* db.run(
									PG.update(SecurityAuditRuns)
										.set({
											status: "incomplete",
											incompleteReason: "cancelled",
											finishedAt: now,
										})
										.where(($) => [
											$.orgId.eq(orgId),
											$.id.eq(runId),
											$.finishedAt.isNull(),
										])
										.returning("id"),
								)
								if (rows.length === 0) return false
								// Reconcile answered agents whose cost write was lost before rolling up usage,
								// so monthly spend and the run's cost total agree.
								yield* reconcileRunCosts(db, orgId, runId)
								// Settle never runs for a cancelled run: its spend is its reservations (an agent
								// may have reserved without an event yet), its tokens its agents' events. The row
								// is locked by the update, so neither can land after these reads.
								const usage = yield* rollupRunUsage(db, orgId, runId)
								yield* db.run(
									PG.update(SecurityAuditRuns)
										.set({
											invocationsSpent: usage.invocationsSpent,
											inputTokens: usage.inputTokens,
											outputTokens: usage.outputTokens,
											costUsd: usage.costUsd,
										})
										.where(($) => [$.orgId.eq(orgId), $.id.eq(runId)]),
								)
								yield* insertEvent(db, event)
								return true
							}),
						),
					)
					return cancelled ? yield* history.getRun(runId) : Option.none()
				})

				const setUsage: SecurityAuditOrgStore["setUsage"] = Effect.fn("SecurityAuditStore.setUsage")(
					function* (rawRunId, usage) {
						const runId = yield* decodeRunId(rawRunId)
						const cost = usage.costUsd
						yield* updateOpenRun(
							runId,
							{
								invocationsSpent: usage.invocations,
								inputTokens: usage.inputTokens,
								outputTokens: usage.outputTokens,
								costUsd: cost === undefined ? undefined : cost,
							},
							"usage",
						)
					},
				)

				const markFixed: SecurityAuditOrgStore["markFixed"] = Effect.fn(
					"SecurityAuditStore.markFixed",
				)(function* (targetId, fingerprints, rawRunId) {
					const runId = yield* decodeRunId(rawRunId)
					if (!Arr.isReadonlyArrayNonEmpty(fingerprints)) return 0
					const now = yield* Clock.currentTimeMillis
					// Only while the run is unfinished, under its row lock: a cancel cannot slip in between.
					return yield* dbExecute((db) =>
						db.transaction(
							Effect.gen(function* () {
								const open = yield* lockOpenRun(db, orgId, runId, "fixed")
								if (Option.isNone(open)) return 0
								const rows = yield* db.run(
									PG.update(SecurityAuditFindings)
										.set({ status: "fixed", fixedRunId: runId, updatedAt: now })
										.where(($) => [
											$.orgId.eq(orgId),
											$.targetId.eq(targetId),
											$.status.eq("open"),
											$.fingerprint.in_(...fingerprints),
										])
										.returning("id"),
								)
								return rows.length
							}),
						),
					)
				})

				const listTargets: SecurityAuditOrgStore["listTargets"] = dbExecute((db) =>
					db.run(
						PG.from(SecurityAuditTargets)
							.select()
							.where(($) => [$.orgId.eq(orgId)])
							.orderBy(($) => [[$.createdAt, "asc"]]),
					),
				).pipe(Effect.withSpan("SecurityAuditStore.listTargets"))

				const getTarget: SecurityAuditOrgStore["getTarget"] = Effect.fn(
					"SecurityAuditStore.getTarget",
				)(function* (targetId) {
					const rows = yield* dbExecute((db) =>
						db.run(
							PG.from(SecurityAuditTargets)
								.select()
								.where(($) => [$.orgId.eq(orgId), $.id.eq(targetId)])
								.limit(1),
						),
					)
					return Option.fromUndefinedOr(rows[0])
				})

				const setExecutionProfile: SecurityAuditOrgStore["setExecutionProfile"] = Effect.fn(
					"SecurityAuditStore.setExecutionProfile",
				)(function* (rawRunId, profile) {
					const runId = yield* decodeRunId(rawRunId)
					yield* updateOpenRun(runId, { executionProfile: profile }, "execution profile")
				})

				const getSettings: SecurityAuditOrgStore["getSettings"] = Effect.gen(function* () {
					const rows = yield* dbExecute((db) =>
						db.run(
							PG.from(SecurityAuditOrgSettings)
								.select()
								.where(($) => [$.orgId.eq(orgId)])
								.limit(1),
						),
					)
					return Option.fromUndefinedOr(rows[0])
				}).pipe(Effect.withSpan("SecurityAuditStore.getSettings"))

				const saveSettings: SecurityAuditOrgStore["saveSettings"] = Effect.fn(
					"SecurityAuditStore.saveSettings",
				)(function* (input) {
					const now = yield* Clock.currentTimeMillis
					const values = {
						monthlySpendLimitUsd: input.monthlySpendLimitUsd,
						discoveryModel: input.discoveryModel,
						validationModel: input.validationModel,
						updatedBy: input.updatedBy,
						updatedAt: now,
					}
					const rows = yield* dbExecute((db) =>
						db.run(
							PG.insertInto(SecurityAuditOrgSettings)
								.values({ orgId, ...values })
								.onConflictDoUpdate({ target: ["orgId"], set: () => values })
								.returning(),
						),
					)
					return yield* firstOrFail(rows, "Security audit settings were not saved")
				})

				return {
					...history,
					...makeAuditSpend(orgId, dbExecute),
					getSettings,
					saveSettings,
					listTargets,
					getTarget,
					setExecutionProfile,
					findConnectedRepository,
					latestPriorRun,
					saveMetadata,
					saveArchitecture,
					saveLedger,
					saveFindings,
					saveReports,
					recordEvent,
					createTarget,
					startRun,
					finishRun,
					cancelRun,
					setUsage,
					markFixed,
				}
			}

			return { forOrg }
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(SecureRandom.layerWebCrypto))

	/** The engine's `AuditStore` for one org, for the run that org started. */
	static readonly auditStoreFor = (orgId: OrgId): Layer.Layer<AuditStore, never, SecurityAuditStore> =>
		Layer.effect(
			AuditStore,
			Effect.gen(function* () {
				const store = yield* SecurityAuditStore
				return store.forOrg(orgId)
			}),
		)
}
