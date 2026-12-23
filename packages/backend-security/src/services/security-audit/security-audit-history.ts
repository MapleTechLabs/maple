import type { OrgId } from "@maple/primitives"
import type {
	SecurityAuditSeverity,
	SecurityAuditTargetId,
	SecurityAuditVerdict,
} from "@maple/domain/security-audit"
import {
	SecurityAuditEvents,
	SecurityAuditFindings,
	SecurityAuditRunFindings,
	SecurityAuditRuns,
	SecurityAuditUnits,
	type SecurityAuditFindingRow,
	type SecurityAuditUnitRow,
} from "@maple/db/tables"
import type { AuditStoreError } from "@maple/security-audit/store"
import type { makeDbExecute } from "@maple/backend-platform/db-execute"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Array as Arr, Clock, Effect, Number as Num, Option, Order, Record as Rec } from "effect"
import {
	decodeCoverageUnit,
	decodeEventDetail,
	decodeFinding,
	decodeRunId,
	decodeUnitStatus,
	decodeUnitSummary,
	keepDecodable,
	lenient,
	lenientRuns,
	securityAuditProgressView,
	selectRuns,
	UNIT_SUMMARY_EXPR,
	warnStale,
	type SecurityAuditEventRecord,
	type SecurityAuditOrgStore,
	type SecurityAuditRunFindingCounts,
	type SecurityAuditRunFindingView,
	type SecurityAuditUnitSummary,
} from "./security-audit-views"

const DEFAULT_RUN_LIST_LIMIT = 50

const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3, informational: 4 } as const

/**
 * By effective severity (confirmed, or a lead's estimate), a confirmed finding before an estimated
 * lead of the same severity; then leads without an estimate, then rejected.
 */
const findingRank = (
	verdict: SecurityAuditVerdict,
	overall: SecurityAuditSeverity | null,
	estimated: SecurityAuditSeverity | null,
) =>
	verdict === "rejected"
		? 11
		: verdict === "needs_validation"
			? estimated === null
				? 10
				: Num.increment(Num.multiply(SEVERITY_RANK[estimated], 2))
			: Num.multiply(SEVERITY_RANK[overall ?? "informational"], 2)

const NO_RUN_FINDINGS: SecurityAuditRunFindingCounts = {
	critical: 0,
	high: 0,
	medium: 0,
	low: 0,
	informational: 0,
	unverified: 0,
	needsValidation: 0,
	rejected: 0,
}

/** The counts keys a stored (verdict, severity, estimate) row adds to. */
const countKeys = (
	verdict: SecurityAuditVerdict,
	overall: SecurityAuditSeverity | null,
	estimated: SecurityAuditSeverity | null,
): ReadonlyArray<keyof SecurityAuditRunFindingCounts> =>
	verdict === "rejected"
		? ["rejected"]
		: verdict === "needs_validation"
			? estimated === null
				? ["needsValidation"]
				: [estimated, "unverified"]
			: [overall ?? "informational"]

export const makeAuditHistory = (
	orgId: OrgId,
	dbExecute: ReturnType<typeof makeDbExecute<AuditStoreError>>,
) => {
	/** The target's lifecycle rows, tolerant of records stored under an older schema. */
	const readFindings = (targetId: SecurityAuditTargetId, fingerprint?: string) =>
		dbExecute((db) =>
			db.run(
				PG.from(SecurityAuditFindings)
					.select(($) => ({ ...$, record: PG.undecoded($.record) }))
					.where(($) => [
						$.orgId.eq(orgId),
						$.targetId.eq(targetId),
						Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(fingerprint), (fp) => $.fingerprint.eq(fp)),
						),
					])
					.orderBy(($) => [
						[$.createdAt, "asc"],
						[$.fingerprint, "asc"],
					]),
			),
		).pipe(
			Effect.flatMap((rows) =>
				keepDecodable(
					rows,
					(row): Option.Option<SecurityAuditFindingRow> =>
						Option.map(decodeFinding(row.record), (record) => ({ ...row, record })),
					"findings",
				),
			),
		)

	const getRun: SecurityAuditOrgStore["getRun"] = Effect.fn("SecurityAuditStore.getRun")(
		function* (rawRunId) {
			const runId = yield* decodeRunId(rawRunId)
			const rows = yield* dbExecute((db) =>
				db.run(
					selectRuns()
						.where(($) => [$.orgId.eq(orgId), $.id.eq(runId)])
						.limit(1),
				),
			).pipe(Effect.flatMap(lenientRuns))
			return Arr.head(rows)
		},
	)

	const listRuns: SecurityAuditOrgStore["listRuns"] = Effect.fn("SecurityAuditStore.listRuns")(
		function* (options) {
			const targetId = options?.targetId
			const statuses = options?.statuses
			return yield* dbExecute((db) =>
				db.run(
					selectRuns()
						.where(($) => [
							$.orgId.eq(orgId),
							Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(targetId), (id) => $.targetId.eq(id)),
							),
							Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(statuses), (s) => $.status.in_(...s)),
							),
						])
						.orderBy(($) => [[$.startedAt, "desc"]])
						.limit(options?.limit ?? DEFAULT_RUN_LIST_LIMIT),
				),
			).pipe(Effect.flatMap(lenientRuns))
		},
	)

	const listUnits: SecurityAuditOrgStore["listUnits"] = Effect.fn("SecurityAuditStore.listUnits")(
		function* (rawRunId) {
			const runId = yield* decodeRunId(rawRunId)
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(SecurityAuditUnits)
						.select(($) => ({
							...$,
							status: PG.undecoded($.status),
							unit: PG.undecoded($.unit),
						}))
						.where(($) => [$.orgId.eq(orgId), $.runId.eq(runId)])
						.orderBy(($) => [[$.coverageId, "asc"]]),
				),
			)
			return yield* keepDecodable(
				rows,
				(row): Option.Option<SecurityAuditUnitRow> =>
					Option.all({
						status: decodeUnitStatus(row.status),
						unit: decodeCoverageUnit(row.unit),
					}).pipe(Option.map((decoded) => ({ ...row, ...decoded }))),
				"ledger units",
			)
		},
	)

	const listUnitSummaries: SecurityAuditOrgStore["listUnitSummaries"] = Effect.fn(
		"SecurityAuditStore.listUnitSummaries",
	)(function* (rawRunId) {
		const runId = yield* decodeRunId(rawRunId)
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(SecurityAuditUnits)
					.select(($) => ({
						coverageId: $.coverageId,
						status: PG.undecoded($.status),
						wave: $.wave,
						agentId: $.agentId,
						unit: UNIT_SUMMARY_EXPR,
					}))
					.where(($) => [$.orgId.eq(orgId), $.runId.eq(runId)])
					.orderBy(($) => [[$.coverageId, "asc"]]),
			),
		)
		const summaries = Arr.map(rows, (row) => ({
			status: decodeUnitStatus(row.status),
			summary: {
				coverageId: row.coverageId,
				wave: row.wave,
				agentId: row.agentId,
				fields: Option.getOrNull(decodeUnitSummary(row.unit)),
			},
		}))
		yield* warnStale(
			"ledger unit fields",
			Arr.filter(summaries, (s) => s.summary.fields === null).length,
			rows.length,
		)
		// The status column is written from the typed ledger; a row without one cannot be shown.
		return yield* keepDecodable(
			summaries,
			({ status, summary }): Option.Option<SecurityAuditUnitSummary> =>
				Option.map(status, (decoded) => ({ ...summary, status: decoded })),
			"ledger unit statuses",
		)
	})

	const listRunFindings: SecurityAuditOrgStore["listRunFindings"] = Effect.fn(
		"SecurityAuditStore.listRunFindings",
	)(function* (rawRunId) {
		const runId = yield* decodeRunId(rawRunId)
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(SecurityAuditRunFindings)
					.select(($) => ({ record: PG.undecoded($.record) }))
					.where(($) => [$.orgId.eq(orgId), $.runId.eq(runId)])
					.orderBy(($) => [[$.fingerprint, "asc"]]),
			),
		)
		return yield* keepDecodable(rows, (row) => decodeFinding(row.record), "run findings")
	})

	const listRunFindingEstimates: SecurityAuditOrgStore["listRunFindingEstimates"] = Effect.fn(
		"SecurityAuditStore.listRunFindingEstimates",
	)(function* (rawRunId) {
		const runId = yield* decodeRunId(rawRunId)
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(SecurityAuditRunFindings)
					.select(($) => ({
						fingerprint: $.fingerprint,
						estimatedSeverity: $.estimatedSeverity,
					}))
					.where(($) => [$.orgId.eq(orgId), $.runId.eq(runId), $.estimatedSeverity.isNotNull()]),
			),
		)
		return new Map(
			Arr.flatMap(rows, (row) =>
				row.estimatedSeverity === null ? [] : [[row.fingerprint, row.estimatedSeverity] as const],
			),
		)
	})

	const listRunFindingViews: SecurityAuditOrgStore["listRunFindingViews"] = Effect.fn(
		"SecurityAuditStore.listRunFindingViews",
	)(function* (rawRunId) {
		const runId = yield* decodeRunId(rawRunId)
		const runs = yield* dbExecute((db) =>
			db.run(
				PG.from(SecurityAuditRuns)
					.select(($) => ({
						targetId: $.targetId,
						sourceRef: $.sourceRef,
						startedAt: $.startedAt,
					}))
					.where(($) => [$.orgId.eq(orgId), $.id.eq(runId)])
					.limit(1),
			),
		)
		const run = runs[0]
		if (run === undefined) return []
		const stored = yield* dbExecute((db) =>
			db.run(
				PG.from(SecurityAuditRunFindings)
					.select(($) => ({
						fingerprint: $.fingerprint,
						verdict: $.verdict,
						overallSeverity: $.overallSeverity,
						estimatedSeverity: $.estimatedSeverity,
						record: PG.undecoded($.record),
					}))
					.where(($) => [$.orgId.eq(orgId), $.runId.eq(runId)]),
			),
		)
		const reported = yield* keepDecodable(
			stored,
			(row) => Option.map(decodeFinding(row.record), (record) => ({ ...row, record })),
			"run findings",
		)
		const fingerprints = Arr.map(reported, (row) => row.fingerprint)
		// The lifecycle columns only: the target's record is the latest run's, not this one's.
		const tracked = Arr.isReadonlyArrayNonEmpty(fingerprints)
			? yield* dbExecute((db) =>
					db.run(
						PG.from(SecurityAuditFindings)
							.select(($) => ({
								fingerprint: $.fingerprint,
								status: $.status,
								statusReason: $.statusReason,
								statusChangedBy: $.statusChangedBy,
								statusChangedAt: $.statusChangedAt,
								firstSeenRunId: $.firstSeenRunId,
								lastSeenRunId: $.lastSeenRunId,
								firstSeenRef: $.firstSeenRef,
								lastSeenRef: $.lastSeenRef,
								fixedRunId: $.fixedRunId,
								createdAt: $.createdAt,
								updatedAt: $.updatedAt,
							}))
							.where(($) => [
								$.orgId.eq(orgId),
								$.targetId.eq(run.targetId),
								$.fingerprint.in_(...fingerprints),
							]),
					),
				)
			: []
		const byFingerprint = new Map(Arr.map(tracked, (row) => [row.fingerprint, row]))
		const views = Arr.map(reported, (row): SecurityAuditRunFindingView => {
			const lifecycle = byFingerprint.get(row.fingerprint) ?? {
				status: "open" as const,
				statusReason: null,
				statusChangedBy: null,
				statusChangedAt: null,
				firstSeenRunId: runId,
				lastSeenRunId: runId,
				firstSeenRef: run.sourceRef,
				lastSeenRef: run.sourceRef,
				fixedRunId: null,
				createdAt: run.startedAt,
				updatedAt: run.startedAt,
			}
			return { ...lifecycle, ...row, orgId, targetId: run.targetId }
		})
		return Arr.sort(
			views,
			Order.combine(
				Order.mapInput(Order.Number, (view: SecurityAuditRunFindingView) =>
					findingRank(view.verdict, view.overallSeverity, view.estimatedSeverity),
				),
				Order.mapInput(Order.String, (view: SecurityAuditRunFindingView) => view.fingerprint),
			),
		)
	})

	const countRunFindings: SecurityAuditOrgStore["countRunFindings"] = Effect.fn(
		"SecurityAuditStore.countRunFindings",
	)(function* (runIds) {
		const zeros = Rec.fromEntries(Arr.map(runIds, (id) => [id, NO_RUN_FINDINGS]))
		if (!Arr.isReadonlyArrayNonEmpty(runIds)) return zeros
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(SecurityAuditRunFindings)
					.select(($) => ({
						runId: $.runId,
						verdict: $.verdict,
						overallSeverity: $.overallSeverity,
						estimatedSeverity: $.estimatedSeverity,
						count: PG.count(),
					}))
					.where(($) => [$.orgId.eq(orgId), $.runId.in_(...runIds)])
					.groupBy("runId", "verdict", "overallSeverity", "estimatedSeverity"),
			),
		)
		return Arr.reduce<(typeof rows)[number], Record<string, SecurityAuditRunFindingCounts>>(
			rows,
			zeros,
			(counts, row) => {
				const keys = countKeys(row.verdict, row.overallSeverity, row.estimatedSeverity)
				const current = counts[row.runId] ?? NO_RUN_FINDINGS
				const next = Arr.reduce(keys, current, (acc, key) => ({
					...acc,
					[key]: Num.sum(acc[key], row.count),
				}))
				return { ...counts, [row.runId]: next }
			},
		)
	})

	const listEvents: SecurityAuditOrgStore["listEvents"] = Effect.fn("SecurityAuditStore.listEvents")(
		function* (rawRunId, options) {
			const runId = yield* decodeRunId(rawRunId)
			const beforeAt = options?.beforeAt
			const beforeId = options?.beforeId
			const query = PG.from(SecurityAuditEvents)
				.select(($) => ({ ...$, detail: PG.undecoded($.detail) }))
				.where(($) => [
					$.orgId.eq(orgId),
					$.runId.eq(runId),
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(beforeAt), (at) =>
							beforeId === undefined
								? $.at.lt(at)
								: PG.or($.at.lt(at), PG.and($.at.eq(at), $.id.lt(beforeId))),
						),
					),
				])
			const limit = options?.limit
			const rows = yield* dbExecute((db) =>
				limit === undefined
					? db.run(
							query.orderBy(($) => [
								[$.at, "asc"],
								[$.id, "asc"],
							]),
						)
					: db
							.run(
								query
									.orderBy(($) => [
										[$.at, "desc"],
										[$.id, "desc"],
									])
									.limit(limit),
							)
							.pipe(Effect.map((page) => Arr.reverse(page))),
			)
			const decoded = Arr.map(rows, (row) => ({
				row,
				detail: lenient({
					isNull: row.detail === null,
					decoded: decodeEventDetail(row.detail),
				}),
			}))
			yield* warnStale("event details", Arr.filter(decoded, (d) => d.detail.stale).length, rows.length)
			return Arr.map(decoded, ({ row, detail }): SecurityAuditEventRecord => ({
				...row,
				detail: detail.value,
			}))
		},
	)

	const runProgress: SecurityAuditOrgStore["runProgress"] = Effect.fn("SecurityAuditStore.runProgress")(
		function* (rawRunId, atWork) {
			const runId = yield* decodeRunId(rawRunId)
			const [phases, answered, newest] = yield* dbExecute((db) =>
				Effect.all([
					db.run(
						PG.from(SecurityAuditEvents)
							.select(($) => ({ ...$, detail: PG.undecoded($.detail) }))
							.where(($) => [$.orgId.eq(orgId), $.runId.eq(runId), $.kind.eq("Phase")])
							.orderBy(($) => [
								[$.at, "asc"],
								[$.id, "asc"],
							]),
					),
					db.run(
						PG.from(SecurityAuditEvents)
							.select("agentId")
							.where(($) => [
								$.orgId.eq(orgId),
								$.runId.eq(runId),
								$.role.in_("candidate-verifier", "record-verifier", "formatter"),
								$.outcome.eq("ok"),
							]),
					),
					db.run(
						PG.from(SecurityAuditEvents)
							.select("at")
							.where(($) => [$.orgId.eq(orgId), $.runId.eq(runId)])
							.orderBy(($) => [[$.at, "desc"]])
							.limit(1),
					),
				]),
			)
			const records = Arr.map(phases, (row): SecurityAuditEventRecord => ({
				...row,
				detail: lenient({ isNull: row.detail === null, decoded: decodeEventDetail(row.detail) })
					.value,
			}))
			return securityAuditProgressView(
				records,
				Arr.flatMap(answered, ({ agentId }) => (agentId === null ? [] : [agentId])),
				Arr.map(atWork, (agent) => agent.agentId),
				newest[0]?.at ?? null,
			)
		},
	)

	const answeredAgents: SecurityAuditOrgStore["answeredAgents"] = Effect.fn(
		"SecurityAuditStore.answeredAgents",
	)(function* (rawRunId) {
		const runId = yield* decodeRunId(rawRunId)
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(SecurityAuditEvents)
					.select("agentId")
					.where(($) => [$.orgId.eq(orgId), $.runId.eq(runId), $.kind.eq("Agent")]),
			),
		)
		return new Set(Arr.flatMap(rows, ({ agentId }) => (agentId === null ? [] : [agentId])))
	})

	const countUnits: SecurityAuditOrgStore["countUnits"] = Effect.fn("SecurityAuditStore.countUnits")(
		function* (rawRunId) {
			const runId = yield* decodeRunId(rawRunId)
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(SecurityAuditUnits)
						.select(($) => ({ status: PG.undecoded($.status), count: PG.count() }))
						.where(($) => [$.orgId.eq(orgId), $.runId.eq(runId)])
						.groupBy("status"),
				),
			)
			return Rec.fromEntries(Arr.map(rows, (row) => [String(row.status), row.count]))
		},
	)

	const listFindings: SecurityAuditOrgStore["listFindings"] = Effect.fn("SecurityAuditStore.listFindings")(
		function* (targetId) {
			return yield* readFindings(targetId)
		},
	)

	const setFindingStatus: SecurityAuditOrgStore["setFindingStatus"] = Effect.fn(
		"SecurityAuditStore.setFindingStatus",
	)(function* (targetId, fingerprint, status, reason, actor) {
		const now = yield* Clock.currentTimeMillis
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.update(SecurityAuditFindings)
					.set({
						status,
						statusReason: reason,
						statusChangedBy: actor,
						statusChangedAt: now,
						// A person's triage is not the revalidation that closed it.
						fixedRunId: null,
						updatedAt: now,
					})
					.where(($) => [$.orgId.eq(orgId), $.targetId.eq(targetId), $.fingerprint.eq(fingerprint)])
					.returning("id"),
			),
		)
		// None only when no finding matched; the stored record is not read back.
		if (rows.length === 0) return Option.none()
		return Option.some({ fingerprint, status, statusReason: reason, statusChangedAt: now })
	})

	return {
		getRun,
		listRuns,
		listUnits,
		listUnitSummaries,
		listRunFindings,
		listRunFindingEstimates,
		listRunFindingViews,
		countRunFindings,
		listEvents,
		runProgress,
		answeredAgents,
		countUnits,
		listFindings,
		setFindingStatus,
	}
}
