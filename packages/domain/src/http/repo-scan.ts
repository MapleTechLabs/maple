import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Schema } from "effect"
import {
	RepoScanFinding,
	RepoScanFindingId,
	RepoScanFindingKind,
	RepoScanFindingStatus,
	RepoScanFindingTriageStatus,
	RepoScanId,
	RepoScanSecretMode,
	RepoScanSecretStatus,
	RepoScanStatus,
	RepoScanTrigger,
} from "../repo-scan"
import { SessionAuthorization } from "./current-tenant"
import { GitCommitSha, VcsRepositoryId } from "./vcs"
import { EndpointAccess, handlerChecks } from "./endpoint-access"
import { HttpTaggedError } from "./error-policy"

// The Security Center's Secrets and Infrastructure as code tabs: gitleaks and Trivy results for
// connected repositories. Dashboard only, served by the api Worker, behind `securityPosture`.

export const REPO_SCAN_FINDING_REASON_MAX_LENGTH = 500

/** One scan as the tabs show it; timestamps are epoch ms. */
export const RepoScanSummary = Schema.Struct({
	id: RepoScanId,
	commitSha: GitCommitSha,
	ref: Schema.NullOr(Schema.String),
	trigger: RepoScanTrigger,
	status: RepoScanStatus,
	/** Null until the secret scan ran. */
	secretMode: Schema.NullOr(RepoScanSecretMode),
	/** Null until the scan completed; anything but `complete` means history is left to read. */
	secretStatus: Schema.NullOr(RepoScanSecretStatus),
	secretCount: Schema.Int,
	misconfigurationCount: Schema.Int,
	error: Schema.NullOr(Schema.String),
	startedAt: Schema.Finite,
	finishedAt: Schema.NullOr(Schema.Finite),
})
export type RepoScanSummary = typeof RepoScanSummary.Type

/** A connected repository, its latest scan (null before the first) and its open findings. */
export const RepoScanRepository = Schema.Struct({
	id: VcsRepositoryId,
	fullName: Schema.String,
	htmlUrl: Schema.String,
	trackedBranch: Schema.String,
	latestScan: Schema.NullOr(RepoScanSummary),
	openSecrets: Schema.Int,
	openMisconfigurations: Schema.Int,
})
export type RepoScanRepository = typeof RepoScanRepository.Type

export const RepoScanRepositoriesResponse = Schema.Struct({
	repositories: Schema.Array(RepoScanRepository),
	/** False on a deployment without a repository sandbox: nothing is scanned, Scan now is refused. */
	scanAvailable: Schema.Boolean,
})
export type RepoScanRepositoriesResponse = typeof RepoScanRepositoriesResponse.Type

/** A finding with the repository named, so the table needs no second read. */
export const RepoScanFindingView = Schema.Struct({
	...RepoScanFinding.fields,
	repositoryFullName: Schema.String,
	repositoryHtmlUrl: Schema.NullOr(Schema.String),
})
export type RepoScanFindingView = typeof RepoScanFindingView.Type

/** Most severe first, then most recently updated. */
export const RepoScanFindingsResponse = Schema.Struct({
	findings: Schema.Array(RepoScanFindingView),
})
export type RepoScanFindingsResponse = typeof RepoScanFindingsResponse.Type

export const RepoScanFindingsQuery = Schema.Struct({
	kind: RepoScanFindingKind,
	status: Schema.optional(RepoScanFindingStatus),
	repositoryId: Schema.optional(VcsRepositoryId),
})
export type RepoScanFindingsQuery = typeof RepoScanFindingsQuery.Type

export const RepoScanFindingUpdateRequest = Schema.Struct({
	status: RepoScanFindingTriageStatus,
	reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(REPO_SCAN_FINDING_REASON_MAX_LENGTH))),
})
export type RepoScanFindingUpdateRequest = typeof RepoScanFindingUpdateRequest.Type

export const RepoScanQueued = Schema.Struct({ queued: Schema.Boolean })

export class RepoScanPersistenceError extends Schema.TaggedError<RepoScanPersistenceError>()(
	"@maple/http/repo-scan/RepoScanPersistenceError",
	/** `cause` names the failure behind it (its tag), never its details. */
	{ message: Schema.String, cause: Schema.optionalKey(Schema.String) },
	{ httpApiStatus: 503 },
) {}

/** The caller lacks `security:manage`, or the org is not in the `securityPosture` rollout. */
export class RepoScanForbiddenError extends Schema.TaggedError<RepoScanForbiddenError>()(
	"@maple/http/repo-scan/RepoScanForbiddenError",
	{ message: Schema.String },
	{ httpApiStatus: 403 },
) {}

export class RepoScanFindingNotFoundError extends Schema.TaggedError<RepoScanFindingNotFoundError>()(
	"@maple/http/repo-scan/RepoScanFindingNotFoundError",
	{ message: Schema.String, findingId: RepoScanFindingId },
	{ httpApiStatus: 404 },
) {}

/**
 * Scan now was refused: no repository sandbox on this deployment, a scan of the repository is
 * running, or one started moments ago.
 */
export const RepoScanConflictReason = Schema.Literals(["no_sandbox", "running", "cooldown"])
export type RepoScanConflictReason = typeof RepoScanConflictReason.Type

export class RepoScanConflictError extends HttpTaggedError<RepoScanConflictError>()(
	"@maple/http/repo-scan/RepoScanConflictError",
	{ message: Schema.String, reason: RepoScanConflictReason },
	{
		status: 409,
		code: "repo_scan_conflict",
		title: "Scan not started",
		retry: "never",
		recovery: "none",
		exposure: "public_message",
	},
) {}

export class RepoScanRepositoryNotFoundError extends Schema.TaggedError<RepoScanRepositoryNotFoundError>()(
	"@maple/http/repo-scan/RepoScanRepositoryNotFoundError",
	{ message: Schema.String, repositoryId: VcsRepositoryId },
	{ httpApiStatus: 404 },
) {}

export class RepoScanApiGroup extends HttpApiGroup.make("repoScan")
	.add(
		HttpApiEndpoint.get("listRepositories", "/repositories", {
			success: RepoScanRepositoriesResponse,
			error: [RepoScanPersistenceError, RepoScanForbiddenError],
		}).annotate(EndpointAccess, handlerChecks("security:manage")),
	)
	.add(
		HttpApiEndpoint.post("scanRepository", "/repositories/:repositoryId/scan", {
			params: { repositoryId: VcsRepositoryId },
			success: RepoScanQueued,
			error: [
				RepoScanPersistenceError,
				RepoScanForbiddenError,
				RepoScanRepositoryNotFoundError,
				RepoScanConflictError,
			],
		}),
	)
	.add(
		HttpApiEndpoint.get("listFindings", "/findings", {
			query: RepoScanFindingsQuery,
			success: RepoScanFindingsResponse,
			error: [RepoScanPersistenceError, RepoScanForbiddenError],
		}).annotate(EndpointAccess, handlerChecks("security:manage")),
	)
	.add(
		HttpApiEndpoint.patch("updateFinding", "/findings/:findingId", {
			params: { findingId: RepoScanFindingId },
			payload: RepoScanFindingUpdateRequest,
			success: RepoScanFindingView,
			error: [RepoScanPersistenceError, RepoScanForbiddenError, RepoScanFindingNotFoundError],
		}),
	)
	.prefix("/internal/repo-scan")
	.middleware(SessionAuthorization)
	.annotate(EndpointAccess, handlerChecks("security:manage")) {}
