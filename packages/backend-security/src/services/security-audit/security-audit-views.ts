import { aiCreditsUsd } from "@maple/domain/billing"
import type {
	SecurityAuditEvent,
	SecurityAuditFinding,
	SecurityAuditRun,
	SecurityAuditRunProgress,
	SecurityAuditTarget,
	SecurityAuditUnit,
} from "@maple/domain/http"
import type { OrgId, UserId } from "@maple/primitives"
import type { VcsRepositoryId } from "@maple/domain/http/vcs"
import {
	SecurityAuditRunId,
	type SecurityAuditFindingStatus,
	type SecurityAuditProfile,
	type SecurityAuditRunKind,
	type SecurityAuditRunStatus,
	type SecurityAuditSeverity,
	SecurityAuditTargetId,
} from "@maple/domain/security-audit"
import {
	SecurityAuditEventDetail,
	SecurityAuditRuns,
	type SecurityAuditEventRow,
	type SecurityAuditFindingRow,
	type SecurityAuditOrgSettingsRow,
	type SecurityAuditRunRow,
	type SecurityAuditTargetRow,
	type SecurityAuditUnitRow,
} from "@maple/db/tables"
import {
	type AuditRole,
	type AuditStoreApi,
	AuditStoreError,
	type Finding,
	type FundingPlan,
} from "@maple/security-audit/store"
import {
	AuditReportsRecord,
	CoverageUnit,
	Finding as FindingSchema,
	RunMetadataRecord,
	UnitStatus,
} from "@maple/security-audit/schema"
import { ExecutionProfile } from "@maple/security-audit/ecosystems"
import * as PG from "@maple-dev/effect-orm/postgres"
import { makePersistenceErrorMapper } from "@maple/backend-platform/db-execute"
import { Array as Arr, Effect, Number as Num, Option, Record as Rec, Schema, String as Str } from "effect"

export interface CreateTargetInput {
	readonly repository: string
	readonly branch: string
	readonly createdBy: UserId
	readonly vcsRepositoryId?: VcsRepositoryId
	readonly profile?: SecurityAuditProfile
	readonly scopePaths?: ReadonlyArray<string>
	readonly sliceIntervalHours?: number
	readonly revalidateOnPush?: boolean
	/** OpenRouter model ids overriding the org's; absent runs on the org's pick. */
	readonly discoveryModel?: string
	readonly validationModel?: string
}

export interface StartRunInput {
	/** The engine's `run_id`; minted here when absent. Starting the same id again is a no-op. */
	readonly runId?: SecurityAuditRunId
	readonly targetId: SecurityAuditTargetId
	readonly kind: SecurityAuditRunKind
	readonly sourceRef: string
	/** Defaults to the target's. */
	readonly profile?: SecurityAuditProfile
	readonly scopePaths?: ReadonlyArray<string>
	readonly budget?: number | null
	/** The OpenRouter model ids the run uses, resolved by the caller. */
	readonly discoveryModel?: string
	readonly validationModel?: string
	readonly workflowInstanceId?: string
}

export interface SaveSettingsInput {
	readonly monthlySpendLimitUsd: number
	readonly discoveryModel: string
	readonly validationModel: string
	readonly updatedBy: UserId
}

/**
 * Whether an agent may launch: `granted`; `held` when paying for it would leave too little for the
 * work it keeps money for; `run_finished`, as a finished run takes no writes.
 */
export type OrgReservation = "granted" | "held" | "run_finished"

export interface OrgSpendCheck {
	/** Epoch ms the org's spend counts from (the start of the UTC month). */
	readonly since: number
	/** Whole US dollars the org may spend since `since`. */
	readonly limitUsd: number
	/** AI credits the org can still spend on anything, in US dollars; null when nothing caps them. */
	readonly creditsLeftUsd: number | null
	/** What the agent pays for its sandbox, in US dollars; fixed on its grant. */
	readonly sandboxFeeUsd: number
	readonly role: AuditRole
	/** Agents that must stay affordable after this one; absent when it spends what was kept for it. */
	readonly keep?: FundingPlan
	/** Provider dollars each role is expected to cost on the run's models (`expectedAgentUsd`). */
	readonly expectedUsd: Rec.ReadonlyRecord<AuditRole, number>
}

/** An agent at work: granted, with no answer or failure recorded yet. */
export interface SecurityAuditActiveAgent {
	readonly agentId: string
	readonly role: string | null
	readonly startedAt: number
}

/** A run's totals as they stand: its own row holds them only once it settles. */
export interface SecurityAuditLiveUsage {
	readonly runId: SecurityAuditRunId
	readonly invocationsSpent: number
	readonly inputTokens: number
	readonly outputTokens: number
	readonly costUsd: number | null
	readonly activeAgents: ReadonlyArray<SecurityAuditActiveAgent>
}

export type FinishRunOutcome =
	| { readonly status: "complete" }
	| { readonly status: "incomplete"; readonly reason: string }
	| { readonly status: "failed"; readonly error: string }
	/** The run stopped before its end: incomplete when it had audited anything, else failed. */
	| { readonly status: "interrupted"; readonly error: string }

export interface RunUsage {
	readonly invocations: number
	readonly inputTokens: number
	readonly outputTokens: number
	readonly costUsd?: number
}

export interface SecurityAuditOrgStore extends AuditStoreApi {
	readonly createTarget: (
		input: CreateTargetInput,
	) => Effect.Effect<SecurityAuditTargetRow, AuditStoreError | SecurityAuditTargetExists>
	/** The org's active GitHub-connected repository by `owner/name`, case-insensitively. */
	readonly findConnectedRepository: (
		repository: string,
	) => Effect.Effect<Option.Option<ConnectedRepository>, AuditStoreError>
	readonly listTargets: Effect.Effect<ReadonlyArray<SecurityAuditTargetRow>, AuditStoreError>
	readonly getTarget: (
		targetId: SecurityAuditTargetId,
	) => Effect.Effect<Option.Option<SecurityAuditTargetRow>, AuditStoreError>
	/** Refuses a disabled target, and a second run while one is in progress. */
	readonly startRun: (
		input: StartRunInput,
	) => Effect.Effect<
		SecurityAuditRunRow,
		AuditStoreError | SecurityAuditRunInProgress | SecurityAuditTargetDisabled
	>
	/**
	 * The run a new one carries forward: the latest finished run that audited the whole target, else
	 * the latest finished run at all, else what a cancelled or interrupted one left.
	 */
	readonly latestPriorRun: (
		targetId: SecurityAuditTargetId,
	) => Effect.Effect<Option.Option<SecurityAuditRunRow>, AuditStoreError>
	/** Settles an unsettled run; a run that already finished (settled or cancelled) is left as it is. */
	readonly finishRun: (runId: string, outcome: FinishRunOutcome) => Effect.Effect<void, AuditStoreError>
	/**
	 * Marks an in-progress run `incomplete` with reason `cancelled` and records who did it, in one
	 * conditional write. None when the run is missing or already finished.
	 */
	readonly cancelRun: (
		runId: string,
		actor: UserId,
	) => Effect.Effect<Option.Option<SecurityAuditRunRow>, AuditStoreError>
	/** Sets the run's totals (absolute, so a retried or replayed write cannot double-count). */
	readonly setUsage: (runId: string, usage: RunUsage) => Effect.Effect<void, AuditStoreError>
	readonly getRun: (runId: string) => Effect.Effect<Option.Option<SecurityAuditRunRow>, AuditStoreError>
	readonly listRuns: (options?: {
		readonly targetId?: SecurityAuditTargetId
		readonly statuses?: Arr.NonEmptyReadonlyArray<SecurityAuditRunStatus>
		readonly limit?: number
	}) => Effect.Effect<ReadonlyArray<SecurityAuditRunRow>, AuditStoreError>
	readonly listUnits: (runId: string) => Effect.Effect<ReadonlyArray<SecurityAuditUnitRow>, AuditStoreError>
	/** Every ledger unit as a lean summary; a unit stored under an older shape keeps its columns. */
	readonly listUnitSummaries: (
		runId: string,
	) => Effect.Effect<ReadonlyArray<SecurityAuditUnitSummary>, AuditStoreError>
	/** Ledger units per status, counted in SQL. */
	readonly countUnits: (runId: string) => Effect.Effect<Record<string, number>, AuditStoreError>
	/** One run's final records, the input a later run carries forward. */
	readonly listRunFindings: (runId: string) => Effect.Effect<ReadonlyArray<Finding>, AuditStoreError>
	/** The level each of a run's leads was estimated at, by fingerprint: a later run carries it. */
	readonly listRunFindingEstimates: (
		runId: string,
	) => Effect.Effect<ReadonlyMap<string, SecurityAuditSeverity>, AuditStoreError>
	/**
	 * Every finding the run holds, rejected included, as this run reported it, with the target's
	 * lifecycle; one the target does not track yet reads as open and first seen here. Most severe first.
	 */
	readonly listRunFindingViews: (
		runId: string,
	) => Effect.Effect<ReadonlyArray<SecurityAuditRunFindingView>, AuditStoreError>
	/** What each run reported, per severity and verdict, counted in SQL; a run with none counts zeros. */
	readonly countRunFindings: (
		runIds: ReadonlyArray<SecurityAuditRunId>,
	) => Effect.Effect<Record<string, SecurityAuditRunFindingCounts>, AuditStoreError>
	/** Oldest first; with a `limit`, the newest page strictly before `beforeAt`. */
	readonly listEvents: (
		runId: string,
		options?: {
			readonly limit?: number | undefined
			readonly beforeAt?: number | undefined
			/** With `beforeAt`, the last event id of the previous page: events in the same millisecond. */
			readonly beforeId?: string | undefined
		},
	) => Effect.Effect<ReadonlyArray<SecurityAuditEventRecord>, AuditStoreError>
	/** The agents of the run whose outcome is recorded, whatever it was. */
	readonly answeredAgents: (runId: string) => Effect.Effect<ReadonlySet<string>, AuditStoreError>
	/** Every phase the run entered, oldest first, and what each checking phase got through. */
	readonly runProgress: (
		runId: string,
		atWork: ReadonlyArray<SecurityAuditActiveAgent>,
	) => Effect.Effect<SecurityAuditRunProgress, AuditStoreError>
	readonly listFindings: (
		targetId: SecurityAuditTargetId,
	) => Effect.Effect<ReadonlyArray<SecurityAuditFindingRow>, AuditStoreError>
	/** Findings a revalidation no longer finds: open ones become `fixed`; returns how many did (0 once the run finished). */
	readonly markFixed: (
		targetId: SecurityAuditTargetId,
		fingerprints: ReadonlyArray<string>,
		runId: string,
	) => Effect.Effect<number, AuditStoreError>
	/** Records how the run may execute target code; a finished run keeps what it had. */
	readonly setExecutionProfile: (
		runId: string,
		profile: ExecutionProfile,
	) => Effect.Effect<void, AuditStoreError>
	/**
	 * Reserves the invocation of `agentId` in `runId` while what is left of the org's money covers it,
	 * the agents at work, what other runs keep, and its own `keep`; adds its sandbox fee to the run.
	 * Idempotent per (run, agent): a retry finds its earlier grant and charges nothing.
	 */
	readonly reserveOrgInvocation: (
		runId: string,
		agentId: string,
		spend: OrgSpendCheck,
	) => Effect.Effect<OrgReservation, AuditStoreError>
	/**
	 * Sets what OpenRouter charged for one granted agent (absolute, so a replay cannot double-count).
	 * A run that finished meanwhile still records it: the money is spent either way.
	 */
	readonly recordAgentCost: (
		runId: string,
		agentId: string,
		costUsd: number,
	) => Effect.Effect<void, AuditStoreError>
	/**
	 * Records model spend from a failed or timed-out attempt under a distinct reservation row
	 * (`failedAttemptAgentId(agentId, attemptId)`) so it is persisted across workflow replays,
	 * counted toward org spend limits, and never masks an unpriced successful retry from
	 * `reconcileRunCosts`.
	 */
	readonly recordFailedAttemptCost: (
		runId: string,
		attemptAgentId: string,
		costUsd: number,
	) => Effect.Effect<void, AuditStoreError>
	/** Total model spend (in OpenRouter USD, pre-markup) recorded on failed attempts of `runId`. */
	readonly failedAttemptSpendUsd: (runId: string) => Effect.Effect<number, AuditStoreError>
	/** What the org's agents cost since `since` (epoch ms), billed as AI credits, in US dollars. */
	readonly orgSpendUsd: (since: number) => Effect.Effect<number, AuditStoreError>
	/** What the org's unfinished runs will still take: their agents at work and the checks they keep money for. */
	readonly orgCommittedUsd: Effect.Effect<number, AuditStoreError>
	/** Totals and agents at work of those of `runIds` that have not finished. */
	readonly liveUsage: (
		runIds: ReadonlyArray<SecurityAuditRunId>,
	) => Effect.Effect<ReadonlyArray<SecurityAuditLiveUsage>, AuditStoreError>
	readonly getSettings: Effect.Effect<Option.Option<SecurityAuditOrgSettingsRow>, AuditStoreError>
	readonly saveSettings: (
		input: SaveSettingsInput,
	) => Effect.Effect<SecurityAuditOrgSettingsRow, AuditStoreError>
	/** A person's triage of one finding, with why; None when the target has no such finding. */
	readonly setFindingStatus: (
		targetId: SecurityAuditTargetId,
		fingerprint: string,
		status: Exclude<SecurityAuditFindingStatus, "fixed">,
		reason: string,
		actor: UserId,
	) => Effect.Effect<Option.Option<SecurityAuditTriage>, AuditStoreError>
}

/** A run's finding: its record, verdict and severity from the run, its lifecycle from the target. */
export type SecurityAuditRunFindingView = Omit<SecurityAuditFindingRow, "id">

export interface SecurityAuditRunFindingCounts {
	readonly critical: number
	readonly high: number
	readonly medium: number
	readonly low: number
	readonly informational: number
	/** How many of the severity counts are needs_validation leads counted by their estimate. */
	readonly unverified: number
	/** Leads without an estimate (stored before the engine estimated). */
	readonly needsValidation: number
	readonly rejected: number
}

/** What a triage write changed; built from the write itself, so an old stored record cannot hide it. */
export interface SecurityAuditTriage {
	readonly fingerprint: string
	readonly status: Exclude<SecurityAuditFindingStatus, "fixed">
	readonly statusReason: string
	readonly statusChangedAt: number
}

export interface ConnectedRepository {
	readonly id: VcsRepositoryId
	readonly fullName: string
}

/** A ledger unit's columns plus its human fields; `fields` is null when the stored unit no longer decodes. */
export interface SecurityAuditUnitSummary {
	readonly coverageId: string
	readonly status: UnitStatus
	readonly wave: number
	readonly agentId: string | null
	readonly fields: UnitSummaryFields | null
}

/** The few fields of a stored unit a listing shows; other keys are ignored, so drift there is harmless. */
const UnitSummaryFields = Schema.Struct({
	subsystem: CoverageUnit.fields.subsystem,
	surface: CoverageUnit.fields.surface,
	boundary: CoverageUnit.fields.boundary,
	attack_class: CoverageUnit.fields.attack_class,
	prior_status: CoverageUnit.fields.prior_status,
	priority: CoverageUnit.fields.priority,
	failed_attempts: CoverageUnit.fields.failed_attempts,
	result_fingerprints: CoverageUnit.fields.result_fingerprints,
	carried_fingerprint: CoverageUnit.fields.carried_fingerprint,
	unresolved: CoverageUnit.fields.unresolved,
})
export type UnitSummaryFields = typeof UnitSummaryFields.Type

/**
 * Only those keys of the stored unit, picked in SQL so a listing never ships prompts, paths or
 * attempts. Absent keys are stripped, which is what the optional fields expect. A constant: no input.
 */
export const UNIT_SUMMARY_EXPR = PG.rawExpr(
	`jsonb_strip_nulls(jsonb_build_object(${Arr.join(
		Arr.map(Rec.keys(UnitSummaryFields.fields), (key) => `'${key}', "unit"->'${key}'`),
		", ",
	)}))`,
	PG.jsonb(),
)

/** An event row whose `detail` is null when it was written under an older shape. */
export type SecurityAuditEventRecord = Omit<SecurityAuditEventRow, "detail"> & {
	readonly detail: SecurityAuditEventRow["detail"] | null
}

// The API's view of each record: the domain shapes `/api/security-audit` returns, read off the rows
// this store writes, so a column and the field it feeds change in one place.

export const securityAuditTargetView = (row: SecurityAuditTargetRow): SecurityAuditTarget => ({
	id: row.id,
	repository: row.repository,
	branch: row.branch,
	enabled: row.enabled,
	profile: row.profile,
	scopePaths: row.scopePaths,
	discoveryModel: row.discoveryModel,
	validationModel: row.validationModel,
	createdBy: row.createdBy,
	createdAt: row.createdAt,
	updatedAt: row.updatedAt,
})

/** The checking phase and item an agent works on, from its id: `verify-w2-7-r1` is `verify-w2-` item 7. */
const CHECKED_ITEM = /^(verify-w\d+-|verify-|record-)(\d+)(?:-|$)/u

const phaseOfPrefix = (prefix: string): string =>
	prefix === "record-"
		? "record-verification"
		: prefix === "verify-"
			? "candidate-validation"
			: `validation-${Str.slice(7, -1)(prefix)}`

/** The items each checking phase holds an agent for, by phase. */
const itemsByPhase = (agentIds: ReadonlyArray<string>): ReadonlyMap<string, ReadonlySet<string>> =>
	Arr.reduce(agentIds, new Map<string, Set<string>>(), (byPhase, agentId) => {
		const [, prefix, item] = CHECKED_ITEM.exec(agentId) ?? []
		if (prefix === undefined || item === undefined) return byPhase
		const phase = phaseOfPrefix(prefix)
		return byPhase.set(phase, new Set(byPhase.get(phase)).add(item))
	})

/**
 * The run's phases with what the checking ones got through: an item counts once a verifier gave a
 * usable answer for it and none is still at work on it (a retry or a second look).
 */
export const securityAuditProgressView = (
	phases: ReadonlyArray<SecurityAuditEventRecord>,
	answered: ReadonlyArray<string>,
	atWork: ReadonlyArray<string>,
	lastEventAt: number | null,
): SecurityAuditRunProgress => {
	const done = itemsByPhase(answered)
	const open = itemsByPhase(atWork)
	return {
		phases: Arr.flatMap(phases, (row) => {
			const phase = row.detail?.phase
			if (phase == null) return []
			const total = row.detail?.total ?? null
			const busy = open.get(phase)
			const items = Arr.filter([...(done.get(phase) ?? [])], (item) => busy?.has(item) !== true)
			return [
				{
					phase,
					detail: row.detail?.detail ?? null,
					at: row.at,
					checked: total === null ? null : Num.ReducerMin.combine(items.length, total),
					total,
				},
			]
		}),
		lastEventAt,
	}
}

const usageView = (
	usage: Pick<SecurityAuditRunRow, "invocationsSpent" | "inputTokens" | "outputTokens" | "costUsd">,
) => ({
	invocationsSpent: usage.invocationsSpent,
	inputTokens: usage.inputTokens,
	outputTokens: usage.outputTokens,
	costUsd: usage.costUsd === null ? null : aiCreditsUsd(usage.costUsd),
})

/** A run as the API shows it; an unfinished one takes its totals and agents from `live`. */
export const securityAuditRunView = (
	row: SecurityAuditRunRow,
	live?: SecurityAuditLiveUsage,
): SecurityAuditRun => ({
	id: row.id,
	targetId: row.targetId,
	kind: row.kind,
	status: row.status,
	sourceRef: row.sourceRef,
	profile: row.profile,
	scopePaths: row.scopePaths,
	budget: row.budget,
	...usageView(live ?? row),
	sandboxUsd: row.sandboxUsd,
	discoveryModel: row.discoveryModel,
	validationModel: row.validationModel,
	incompleteReason: row.incompleteReason,
	error: row.error,
	startedAt: row.startedAt,
	finishedAt: row.finishedAt,
	...Option.match(Option.fromUndefinedOr(live), {
		onNone: () => undefined,
		onSome: (live) => ({ activity: { reservedUsd: row.reservedUsd, activeAgents: live.activeAgents } }),
	}),
})

export const securityAuditEventView = (row: SecurityAuditEventRecord): SecurityAuditEvent => ({
	id: row.id,
	at: row.at,
	kind: row.kind,
	role: row.role,
	agentId: row.agentId,
	outcome: row.outcome,
	message: row.detail?.message ?? null,
	phase: row.detail?.phase ?? null,
	detail: row.detail?.detail ?? null,
	costUsd: row.detail?.costUsd == null ? null : aiCreditsUsd(row.detail.costUsd),
	inputTokens: row.inputTokens,
	outputTokens: row.outputTokens,
})

export const securityAuditFindingView = (row: Omit<SecurityAuditFindingRow, "id">): SecurityAuditFinding => ({
	fingerprint: row.fingerprint,
	targetId: row.targetId,
	verdict: row.verdict,
	overallSeverity: row.overallSeverity,
	// The column is only ever set on needs_validation rows; the guard keeps the contract if one is not.
	estimatedSeverity: row.verdict === "needs_validation" ? row.estimatedSeverity : null,
	status: row.status,
	statusReason: row.statusReason,
	statusChangedBy: row.statusChangedBy,
	statusChangedAt: row.statusChangedAt,
	record: row.record,
	firstSeenRunId: row.firstSeenRunId,
	lastSeenRunId: row.lastSeenRunId,
	firstSeenRef: row.firstSeenRef,
	lastSeenRef: row.lastSeenRef,
	fixedRunId: row.fixedRunId,
	createdAt: row.createdAt,
	updatedAt: row.updatedAt,
})

/** A unit's unresolved notes trimmed, and only the first few: the listing stays lean for large ledgers. */
const MAX_UNRESOLVED = 3
const MAX_UNRESOLVED_CHARS = 300
const MAX_RESULT_FINGERPRINTS = 20

export const securityAuditUnitView = (row: SecurityAuditUnitSummary): SecurityAuditUnit => ({
	coverageId: row.coverageId,
	status: row.status,
	wave: row.wave,
	agentId: row.agentId,
	stale: row.fields === null,
	subsystem: row.fields?.subsystem ?? null,
	surface: row.fields?.surface ?? null,
	boundary: row.fields?.boundary ?? null,
	attackClass: row.fields?.attack_class ?? null,
	priorStatus: row.fields?.prior_status ?? null,
	priority: row.fields?.priority ?? null,
	failedAttempts: row.fields?.failed_attempts ?? null,
	resultFingerprints: (row.fields?.result_fingerprints ?? []).slice(0, MAX_RESULT_FINGERPRINTS),
	carriedFingerprint: row.fields?.carried_fingerprint ?? null,
	unresolved: Arr.map((row.fields?.unresolved ?? []).slice(0, MAX_UNRESOLVED), (note) =>
		Str.slice(0, MAX_UNRESOLVED_CHARS)(note),
	),
})

export class SecurityAuditRunInProgress extends Schema.TaggedError<SecurityAuditRunInProgress>()(
	"@maple/backend/security-audit/RunInProgress",
	{ message: Schema.String, targetId: SecurityAuditTargetId },
) {}

export class SecurityAuditTargetDisabled extends Schema.TaggedError<SecurityAuditTargetDisabled>()(
	"@maple/backend/security-audit/TargetDisabled",
	{ message: Schema.String, targetId: SecurityAuditTargetId },
) {}

export class SecurityAuditTargetExists extends Schema.TaggedError<SecurityAuditTargetExists>()(
	"@maple/backend/security-audit/TargetExists",
	{ message: Schema.String, repository: Schema.String, branch: Schema.String },
) {}

export interface SecurityAuditStoreApi {
	readonly forOrg: (orgId: OrgId) => SecurityAuditOrgStore
}

export const decodeCoverageUnit = Schema.decodeUnknownOption(CoverageUnit)
export const decodeUnitStatus = Schema.decodeUnknownOption(UnitStatus)
export const decodeUnitSummary = Schema.decodeUnknownOption(UnitSummaryFields)
export const decodeFinding = Schema.decodeUnknownOption(FindingSchema)
const decodeRunMetadata = Schema.decodeUnknownOption(RunMetadataRecord)
const decodeReports = Schema.decodeUnknownOption(AuditReportsRecord)
const decodeExecutionProfile = Schema.decodeUnknownOption(ExecutionProfile)
export const decodeEventDetail = Schema.decodeUnknownOption(SecurityAuditEventDetail)

/** A stored jsonb value under the current schema, or null when it was written under an older one. */
export const lenient = <A>(stored: { readonly isNull: boolean; readonly decoded: Option.Option<A> }) =>
	stored.isNull
		? { value: null, stale: false }
		: Option.match(stored.decoded, {
				onNone: () => ({ value: null, stale: true }),
				onSome: (value) => ({ value, stale: false }),
			})

export const warnStale = (what: string, stale: number, total: number) =>
	stale === 0
		? Effect.void
		: Effect.logWarning(`Read stored ${what} under an older shape as null`).pipe(
				Effect.annotateLogs({ stale, total }),
			)

export type RawRunRow = Omit<SecurityAuditRunRow, "metadata" | "reports" | "executionProfile"> & {
	readonly metadata: unknown
	readonly reports: unknown
	readonly executionProfile: unknown
}

/** Runs with `metadata` and `reports` read leniently: an old shape becomes null, not a failure. */
export const lenientRuns = (rows: ReadonlyArray<RawRunRow>) =>
	Effect.gen(function* () {
		const decoded = Arr.map(rows, (row) => {
			const metadata = lenient({
				isNull: row.metadata === null,
				decoded: decodeRunMetadata(row.metadata),
			})
			const reports = lenient({ isNull: row.reports === null, decoded: decodeReports(row.reports) })
			const executionProfile = lenient({
				isNull: row.executionProfile === null,
				decoded: decodeExecutionProfile(row.executionProfile),
			})
			return {
				row: {
					...row,
					metadata: metadata.value,
					reports: reports.value,
					executionProfile: executionProfile.value,
				},
				stale: metadata.stale || reports.stale || executionProfile.stale,
			}
		})
		yield* warnStale("run metadata or reports", Arr.filter(decoded, (d) => d.stale).length, rows.length)
		return Arr.map(decoded, (d): SecurityAuditRunRow => d.row)
	})

export const selectRuns = () =>
	PG.from(SecurityAuditRuns).select(($) => ({
		...$,
		metadata: PG.undecoded($.metadata),
		reports: PG.undecoded($.reports),
		executionProfile: PG.undecoded($.executionProfile),
	}))

/**
 * Keeps the rows that still decode against the current schemas. Stored jsonb outlives a skill
 * upgrade that tightens them; one stale row must not fail every later run that reads it.
 */
export const keepDecodable = <Raw, A>(
	rows: ReadonlyArray<Raw>,
	decode: (row: Raw) => Option.Option<A>,
	what: string,
) =>
	Effect.gen(function* () {
		const decoded = Arr.getSomes(Arr.map(rows, decode))
		const skipped = Num.subtract(rows.length, decoded.length)
		if (skipped > 0) {
			yield* Effect.logWarning(`Skipped stored ${what} that no longer decode`).pipe(
				Effect.annotateLogs({ skipped, total: rows.length }),
			)
		}
		return decoded
	})

export const firstOrFail = <A>(rows: ReadonlyArray<A>, message: string) =>
	rows[0] === undefined ? Effect.fail(new AuditStoreError({ message })) : Effect.succeed(rows[0])

export const toStoreError = makePersistenceErrorMapper(
	AuditStoreError,
	"Security audit store operation failed",
)

const quoteJson = Schema.encodeSync(Schema.fromJsonString(Schema.String))
export const toTargetId = Schema.decodeSync(SecurityAuditTargetId)

export const decodeRunId = (raw: string) =>
	Schema.decodeEffect(SecurityAuditRunId)(raw).pipe(
		Effect.mapError(
			() => new AuditStoreError({ message: `Invalid security audit run id: ${quoteJson(raw)}` }),
		),
	)

export const runNotFound = (runId: string) =>
	new AuditStoreError({ message: `Security audit run ${runId} not found` })
