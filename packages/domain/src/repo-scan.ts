/**
 * Identifiers and states of the repository scanner: a scan runs gitleaks (secrets in git history)
 * and Trivy's misconfiguration checks (infrastructure as code) over one commit in the repository
 * sandbox, and follows each result as a finding.
 */
import { Number as Num, Schema } from "effect"
import { RepoScanTrigger, GitCommitSha, VcsRepositoryId } from "./http/vcs"
import { UserId } from "@maple/primitives"
import { AdvisorySeverity } from "./package-advisories"
import { SecurityAuditFindingStatus } from "./security-audit"

export const RepoScanId = Schema.String.check(Schema.isUUID()).pipe(
	Schema.brand("@maple/RepoScanId"),
	Schema.annotate({ identifier: "@maple/RepoScanId", title: "Repository Scan ID" }),
)
export type RepoScanId = typeof RepoScanId.Type

/** Derived from the finding's key, so the same result keeps its id across scans. */
export const RepoScanFindingId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u)).pipe(
	Schema.brand("@maple/RepoScanFindingId"),
	Schema.annotate({ identifier: "@maple/RepoScanFindingId", title: "Repository Scan Finding ID" }),
)
export type RepoScanFindingId = typeof RepoScanFindingId.Type

export { RepoScanTrigger }

export const RepoScanStatus = Schema.Literals(["running", "completed", "failed"])
export type RepoScanStatus = typeof RepoScanStatus.Type

/** `secret` comes from gitleaks, `misconfiguration` from `trivy config`. */
export const RepoScanFindingKind = Schema.Literals(["secret", "misconfiguration"])
export type RepoScanFindingKind = typeof RepoScanFindingKind.Type

/** `full` read the whole history; `incremental` only the commits since the last scan. */
export const RepoScanSecretMode = Schema.Literals(["full", "incremental"])
export type RepoScanSecretMode = typeof RepoScanSecretMode.Type

/**
 * How much of the history the secret scan covered. `complete`: all of its range, so the next scan
 * reads only what comes after. `truncated`: more secrets than a scan keeps. `timed_out`: gitleaks
 * ran out of time. `skipped`: not run, because the last attempt timed out recently. Only a
 * `complete` scan moves the start of the next one.
 */
export const RepoScanSecretStatus = Schema.Literals(["complete", "truncated", "timed_out", "skipped"])
export type RepoScanSecretStatus = typeof RepoScanSecretStatus.Type

/** Scan now on a repository scanned this recently is refused (and a queued duplicate not run). */
export const REPO_SCAN_MANUAL_COOLDOWN_MS = Num.multiply(Num.multiply(2, 60), 1000)
/** A scan `running` longer than this died with its worker; the next scan of the repo settles it. */
export const REPO_SCAN_ABANDONED_AFTER_MS = Num.multiply(Num.multiply(30, 60), 1000)

export const RepoScanSeverity = AdvisorySeverity
export type RepoScanSeverity = AdvisorySeverity

/** The audit lifecycle: `fixed` reopens when the result comes back, a triaged one never does. */
export const RepoScanFindingStatus = SecurityAuditFindingStatus
export type RepoScanFindingStatus = SecurityAuditFindingStatus

/** What a person may set; `fixed` comes only from a scan that no longer reports it. */
export const RepoScanFindingTriageStatus = Schema.Literals(["open", "dismissed", "accepted_risk"])
export type RepoScanFindingTriageStatus = typeof RepoScanFindingTriageStatus.Type

/** A finding on the wire, the row as it is; timestamps are epoch ms. Never carries a secret value. */
export const RepoScanFinding = Schema.Struct({
	id: RepoScanFindingId,
	repositoryId: VcsRepositoryId,
	kind: RepoScanFindingKind,
	/** The gitleaks rule id, or the Trivy check id (`AWS-0086`). */
	ruleId: Schema.String,
	title: Schema.String,
	description: Schema.NullOr(Schema.String),
	severity: RepoScanSeverity,
	filePath: Schema.String,
	startLine: Schema.NullOr(Schema.Int),
	endLine: Schema.NullOr(Schema.Int),
	/** Secrets: the commit that added it. */
	commitSha: Schema.NullOr(GitCommitSha),
	/** Secrets: when that commit was authored. */
	authoredAt: Schema.NullOr(Schema.Finite),
	/** Secrets: the gitleaks fingerprint (`commit:file:rule:line`). */
	fingerprint: Schema.NullOr(Schema.String),
	/** Misconfigurations: what to change. */
	resolution: Schema.NullOr(Schema.String),
	/** Misconfigurations: the file type Trivy read (`terraform`, `dockerfile`, ...). */
	resourceType: Schema.NullOr(Schema.String),
	/** Misconfigurations: the resource the check failed on (`aws_s3_bucket.assets`). */
	resource: Schema.NullOr(Schema.String),
	primaryUrl: Schema.NullOr(Schema.String),
	status: RepoScanFindingStatus,
	firstSeenScanId: RepoScanId,
	lastSeenScanId: RepoScanId,
	firstSeenSha: GitCommitSha,
	lastSeenSha: GitCommitSha,
	fixedScanId: Schema.NullOr(RepoScanId),
	fixedSha: Schema.NullOr(GitCommitSha),
	statusReason: Schema.NullOr(Schema.String),
	statusChangedBy: Schema.NullOr(UserId),
	statusChangedAt: Schema.NullOr(Schema.Finite),
	createdAt: Schema.Finite,
	updatedAt: Schema.Finite,
})
export type RepoScanFinding = typeof RepoScanFinding.Type
