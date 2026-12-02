// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The code security audit's reads, keyed by org: targets, runs, findings, one run, the settings. */
import {
	SecurityAuditFindingsResponse,
	SecurityAuditRunDetail,
	SecurityAuditRunsResponse,
	SecurityAuditSettings,
	SecurityAuditTargetsResponse,
} from "@maple/domain/http"
import { SecurityAuditRunId, SecurityAuditTargetId } from "@maple/domain/security-audit"
import { Query } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Effect, type Result, Schema } from "effect"
import { getRun, getSettings, listFindings, listRuns, listTargets } from "../../page/security/kit/api"
import { cachedRead } from "./define"

/** Targets: a target added invalidates them. */
export const SecurityTargetsTag = Query.Tag("securityCodeTargets")
/** Every run list and run detail: a run started, cancelled or finished invalidates them. */
export const SecurityRunsTag = Query.Tag("securityCodeRuns")
/** Every target's findings: a triage write or a finished run invalidates them. */
export const SecurityFindingsTag = Query.Tag("securityCodeFindings")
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
