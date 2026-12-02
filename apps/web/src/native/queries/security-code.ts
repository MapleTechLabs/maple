// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The code security audit's reads, keyed by org: targets, runs, findings, one run, the settings. */
import {
	SECURITY_AUDIT_EVENTS_DEFAULT_LIMIT,
	SecurityAuditEventsResponse,
	SecurityAuditFindingsResponse,
	SecurityAuditUnitsResponse,
	SecurityAuditRunDetail,
	SecurityAuditRunsResponse,
	SecurityAuditSettings,
	SecurityAuditTargetsResponse,
} from "@maple/domain/http"
import { SecurityAuditRunId, SecurityAuditTargetId } from "@maple/domain/security-audit"
import { Query } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Record as Rec, type Result, Result as Res, Schema } from "effect"
import {
	getRun,
	getSettings,
	listFindings,
	listRunEvents,
	listRunFindings,
	listRunUnits,
	listRuns,
	listTargets,
} from "../../page/security/kit/api"
import { cachedRead } from "./define"

/** Targets: a target added invalidates them. */
export const SecurityTargetsTag = Query.Tag("securityCodeTargets")
/** Every run list and run detail: a run started, cancelled or finished invalidates them. */
export const SecurityRunsTag = Query.Tag("securityCodeRuns")
/** Every target's findings: a triage write or a finished run invalidates them. */
export const SecurityFindingsTag = Query.Tag("securityCodeFindings")
/** One run's events and ledger: a poll, a cancel or Try again reads them again. */
export const SecurityRunLogTag = Query.Tag("securityCodeRunLog")
/** The org's spend limit, this month's spend and its default models. */
export const SecuritySettingsTag = Query.Tag("securityCodeSettings")

/** The kit's reads settle into a `Result`; a query wants the failure in its error channel. */
const unsettle = <A, R>(effect: Effect.Effect<Result.Result<A, LoadFailure>, never, R>) =>
	Effect.flatMap(effect, (result) => Effect.fromResult(result))

type OrgArgs = { readonly orgId: string }
type TargetArgs = OrgArgs & { readonly targetId: SecurityAuditTargetId }
type RunArgs = OrgArgs & { readonly runId: SecurityAuditRunId }

const orgOf = (args: OrgArgs) => args.orgId

export const targetsRead = cachedRead({
	operation: "securityAudit.listTargets",
	idleTtlMs: 30_000,
	schema: SecurityAuditTargetsResponse,
	orgId: orgOf,
	input: () => ({}),
	load: () => unsettle(listTargets),
})

export const runsRead = cachedRead({
	operation: "securityAudit.listRuns",
	idleTtlMs: 30_000,
	schema: SecurityAuditRunsResponse,
	orgId: orgOf,
	input: () => ({}),
	load: () => unsettle(listRuns()),
})

export const targetRunsRead = cachedRead({
	operation: "securityAudit.listRuns",
	idleTtlMs: 30_000,
	schema: SecurityAuditRunsResponse,
	orgId: (args: TargetArgs) => args.orgId,
	input: ({ targetId }) => ({ targetId }),
	load: ({ targetId }) => unsettle(listRuns(targetId)),
})

export const findingsRead = cachedRead({
	operation: "securityAudit.listFindings",
	idleTtlMs: 30_000,
	schema: SecurityAuditFindingsResponse,
	orgId: (args: TargetArgs) => args.orgId,
	input: ({ targetId }) => ({ targetId }),
	load: ({ targetId }) => unsettle(listFindings(targetId)),
})

export const runRead = cachedRead({
	operation: "securityAudit.getRun",
	idleTtlMs: 30_000,
	schema: SecurityAuditRunDetail,
	orgId: (args: RunArgs) => args.orgId,
	input: ({ runId }) => ({ runId }),
	load: ({ runId }) => unsettle(getRun(runId)),
})

export const settingsRead = cachedRead({
	operation: "securityAudit.getSettings",
	idleTtlMs: 30_000,
	schema: SecurityAuditSettings,
	orgId: orgOf,
	input: () => ({}),
	load: () => unsettle(getSettings),
})

const STALE = "30 seconds"

export class ListSecurityTargets extends Query.Service<ListSecurityTargets>()("maple/SecurityCodeTargets", {
	args: { orgId: Schema.String },
	success: SecurityAuditTargetsResponse,
	error: LoadFailure,
	staleTime: STALE,
	tags: [SecurityTargetsTag],
}) {
	static readonly layer = this.toLayer(targetsRead.fetcher)
}

export class ListSecurityRuns extends Query.Service<ListSecurityRuns>()("maple/SecurityCodeRuns", {
	args: { orgId: Schema.String },
	success: SecurityAuditRunsResponse,
	error: LoadFailure,
	staleTime: STALE,
	tags: [SecurityRunsTag],
}) {
	static readonly layer = this.toLayer(runsRead.fetcher)
}

export class ListSecurityTargetRuns extends Query.Service<ListSecurityTargetRuns>()(
	"maple/SecurityCodeTargetRuns",
	{
		args: { orgId: Schema.String, targetId: SecurityAuditTargetId },
		success: SecurityAuditRunsResponse,
		error: LoadFailure,
		staleTime: STALE,
		tags: [SecurityRunsTag],
	},
) {
	static readonly layer = this.toLayer(targetRunsRead.fetcher)
}

export class ListSecurityFindings extends Query.Service<ListSecurityFindings>()(
	"maple/SecurityCodeFindings",
	{
		args: { orgId: Schema.String, targetId: SecurityAuditTargetId },
		success: SecurityAuditFindingsResponse,
		error: LoadFailure,
		staleTime: STALE,
		tags: [SecurityFindingsTag],
	},
) {
	static readonly layer = this.toLayer(findingsRead.fetcher)
}

export class GetSecurityRun extends Query.Service<GetSecurityRun>()("maple/SecurityCodeRun", {
	args: { orgId: Schema.String, runId: SecurityAuditRunId },
	success: SecurityAuditRunDetail,
	error: LoadFailure,
	staleTime: STALE,
	tags: [SecurityRunsTag],
}) {
	static readonly layer = this.toLayer(runRead.fetcher)
}

export class GetSecuritySettings extends Query.Service<GetSecuritySettings>()("maple/SecurityCodeSettings", {
	args: { orgId: Schema.String },
	success: SecurityAuditSettings,
	error: LoadFailure,
	staleTime: STALE,
	tags: [SecuritySettingsTag],
}) {
	static readonly layer = this.toLayer(settingsRead.fetcher)
}

// The tabs read one list per target (findings, own runs) and each target's latest run. A page holds
// one query per kind over every id: each id's read still goes through its own cached key.

const TargetIds = Schema.Array(SecurityAuditTargetId)

/** Each id's read settled, beside its id. */
const settleEach = <Id extends string, A, E, R>(
	ids: ReadonlyArray<Id>,
	one: (id: Id) => Effect.Effect<A, E, R>,
): Effect.Effect<ReadonlyArray<readonly [Id, Result.Result<A, E>]>, never, R> =>
	Effect.forEach(ids, (id) => Effect.map(Effect.result(one(id)), (result) => [id, result] as const), {
		concurrency: "unbounded",
	})

const answersOf = <Id extends string, A, E>(
	settled: ReadonlyArray<readonly [Id, Result.Result<A, E>]>,
): Record<string, A> =>
	Rec.fromEntries(
		Arr.flatMap(settled, ([id, result]): ReadonlyArray<readonly [string, A]> =>
			Res.isSuccess(result) ? [[id, result.success]] : [],
		),
	)

/**
 * Each target's findings, and each target whose read failed with its failure: one target failing
 * leaves the others' findings in place, as the Foldkit page held one slot per target.
 */
export const AllSecurityFindings = Schema.Struct({
	byTarget: Schema.Record(Schema.String, SecurityAuditFindingsResponse),
	failed: Schema.Record(Schema.String, LoadFailure),
})
export type AllSecurityFindings = typeof AllSecurityFindings.Type

export class ListAllSecurityFindings extends Query.Service<ListAllSecurityFindings>()(
	"maple/SecurityCodeAllFindings",
	{
		args: { orgId: Schema.String, targetIds: TargetIds },
		success: AllSecurityFindings,
		error: LoadFailure,
		staleTime: STALE,
		tags: [SecurityFindingsTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			findingsRead.fetcher,
			(one) =>
				({ orgId, targetIds }) =>
					Effect.map(
						settleEach(targetIds, (targetId) => one({ orgId, targetId })),
						(settled): AllSecurityFindings => ({
							byTarget: answersOf(settled),
							failed: Rec.fromEntries(
								Arr.flatMap(
									settled,
									([id, result]): ReadonlyArray<readonly [string, LoadFailure]> =>
										Res.isFailure(result) ? [[id, result.failure]] : [],
								),
							),
						}),
					),
		),
	)
}

/** Every answered read of `ids`, by id; a failed one is left out, as the Foldkit page dropped it. */
const answered = <Id extends string, A, E, R>(
	ids: ReadonlyArray<Id>,
	one: (id: Id) => Effect.Effect<A, E, R>,
): Effect.Effect<Record<string, A>, never, R> => Effect.map(settleEach(ids, one), answersOf)

/** Each target's own runs: its latest run and this month's spend, past the global list's cap. */
export class ListAllSecurityTargetRuns extends Query.Service<ListAllSecurityTargetRuns>()(
	"maple/SecurityCodeAllTargetRuns",
	{
		args: { orgId: Schema.String, targetIds: TargetIds },
		success: Schema.Record(Schema.String, SecurityAuditRunsResponse),
		error: LoadFailure,
		staleTime: STALE,
		tags: [SecurityRunsTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			targetRunsRead.fetcher,
			(one) =>
				({ orgId, targetIds }) =>
					answered(targetIds, (targetId) => one({ orgId, targetId })),
		),
	)
}

/** Each target's latest run with its coverage counts. */
export class GetSecurityLatestRuns extends Query.Service<GetSecurityLatestRuns>()(
	"maple/SecurityCodeLatestRuns",
	{
		args: { orgId: Schema.String, runIds: Schema.Array(SecurityAuditRunId) },
		success: Schema.Record(Schema.String, SecurityAuditRunDetail),
		error: LoadFailure,
		staleTime: STALE,
		tags: [SecurityRunsTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			runRead.fetcher,
			(one) =>
				({ orgId, runIds }) =>
					answered(runIds, (runId) => one({ orgId, runId })),
		),
	)
}

// One run's own reads: its newest page of events, its coverage ledger and what it reported.

type RunOnly = { readonly orgId: string; readonly runId: SecurityAuditRunId }

export const runEventsRead = cachedRead({
	operation: "securityAudit.listRunEvents",
	idleTtlMs: 30_000,
	schema: SecurityAuditEventsResponse,
	orgId: (args: RunOnly) => args.orgId,
	input: ({ runId }) => ({ runId }),
	load: ({ runId }) => unsettle(listRunEvents(runId, { limit: SECURITY_AUDIT_EVENTS_DEFAULT_LIMIT })),
})

export const runUnitsRead = cachedRead({
	operation: "securityAudit.listRunUnits",
	idleTtlMs: 30_000,
	schema: SecurityAuditUnitsResponse,
	orgId: (args: RunOnly) => args.orgId,
	input: ({ runId }) => ({ runId }),
	load: ({ runId }) => unsettle(listRunUnits(runId)),
})

/** What this run reported, from its own snapshot: a later run seeing them again changes nothing. */
export const runFindingsRead = cachedRead({
	operation: "securityAudit.listRunFindings",
	idleTtlMs: 30_000,
	schema: SecurityAuditFindingsResponse,
	orgId: (args: RunOnly) => args.orgId,
	input: ({ runId }) => ({ runId }),
	load: ({ runId }) => unsettle(listRunFindings(runId)),
})

const RUN_ARGS = { orgId: Schema.String, runId: SecurityAuditRunId }

export class ListSecurityRunEvents extends Query.Service<ListSecurityRunEvents>()(
	"maple/SecurityCodeRunEvents",
	{
		args: RUN_ARGS,
		success: SecurityAuditEventsResponse,
		error: LoadFailure,
		staleTime: STALE,
		tags: [SecurityRunLogTag],
	},
) {
	static readonly layer = this.toLayer(runEventsRead.fetcher)
}

export class ListSecurityRunUnits extends Query.Service<ListSecurityRunUnits>()(
	"maple/SecurityCodeRunUnits",
	{
		args: RUN_ARGS,
		success: SecurityAuditUnitsResponse,
		error: LoadFailure,
		staleTime: STALE,
		tags: [SecurityRunLogTag],
	},
) {
	static readonly layer = this.toLayer(runUnitsRead.fetcher)
}

export class ListSecurityRunFindings extends Query.Service<ListSecurityRunFindings>()(
	"maple/SecurityCodeRunFindings",
	{
		args: RUN_ARGS,
		success: SecurityAuditFindingsResponse,
		error: LoadFailure,
		staleTime: STALE,
		tags: [SecurityFindingsTag],
	},
) {
	static readonly layer = this.toLayer(runFindingsRead.fetcher)
}
