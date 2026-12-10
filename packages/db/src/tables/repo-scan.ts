import * as PG from "@maple-dev/effect-orm/postgres"
import { GitCommitSha, VcsRepositoryId } from "@maple/domain/http/vcs"
import { AdvisorySeverity } from "@maple/domain/package-advisories"
import {
	RepoScanFindingId,
	RepoScanFindingKind,
	RepoScanFindingStatus,
	RepoScanId,
	RepoScanSecretMode,
	RepoScanSecretStatus,
	RepoScanStatus,
	RepoScanTrigger,
} from "@maple/domain/repo-scan"
import { OrgId, UserId } from "@maple/primitives"

// Repository scans for secrets (gitleaks) and infrastructure-as-code misconfigurations (Trivy).
// No FKs (house style): the store enforces the links and always filters by org. No column ever
// holds a secret value: gitleaks runs with `--redact` and the parser drops `Secret` and `Match`.

const repoScanColumns = {
	id: PG.brand(PG.text, RepoScanId),
	orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
	repositoryId: PG.column(PG.brand(PG.text, VcsRepositoryId), { name: "repository_id" }),
	commitSha: PG.column(PG.brand(PG.text, GitCommitSha), { name: "commit_sha" }),
	ref: PG.nullable(PG.text),
	trigger: PG.brand(PG.text, RepoScanTrigger),
	status: PG.column(PG.brand(PG.text, RepoScanStatus), { default: "running" }),
	/** The last scanned commit this one read history from; null for a full-history read. */
	secretBaseSha: PG.column(PG.nullable(PG.brand(PG.text, GitCommitSha)), { name: "secret_base_sha" }),
	secretMode: PG.column(PG.nullable(PG.brand(PG.text, RepoScanSecretMode)), { name: "secret_mode" }),
	/** Null until the scan completes; only `complete` moves where the next secret scan starts. */
	secretStatus: PG.column(PG.nullable(PG.brand(PG.text, RepoScanSecretStatus)), { name: "secret_status" }),
	secretCount: PG.column(PG.int4, { name: "secret_count", default: 0 }),
	misconfigurationCount: PG.column(PG.int4, { name: "misconfiguration_count", default: 0 }),
	error: PG.nullable(PG.text),
	startedAt: PG.column(PG.timestamptzMillis, { name: "started_at" }),
	finishedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "finished_at" }),
}
type RepoScanColumns = PG.ColumnsOf<typeof repoScanColumns>

/**
 * One scan of a repository's tracked branch head. The newest one whose secret scan read its whole
 * range is where the next secret scan starts.
 */
export const RepoScans = PG.table("repo_scans", {
	columns: repoScanColumns,
	primaryKey: ["id"],
	indexes: [
		PG.index("repo_scans_org_started_idx", ["orgId", "startedAt"]),
		PG.index("repo_scans_repo_started_idx", ["repositoryId", "startedAt"]),
		// One running scan per repository: a second start is refused, not run alongside.
		PG.uniqueIndex<RepoScanColumns>("repo_scans_repo_running_idx", ["repositoryId"], {
			where: ($) => $.status.eq("running"),
		}),
	],
	tenantColumn: "orgId",
})

/**
 * A secret or a misconfiguration in one repository, followed across scans. A `fixed`
 * misconfiguration that comes back reopens; a dismissed or accepted one never does. A secret stays
 * in history once committed, so only triage closes it.
 */
export const RepoScanFindings = PG.table("repo_scan_findings", {
	columns: {
		id: PG.brand(PG.text, RepoScanFindingId),
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		repositoryId: PG.column(PG.brand(PG.text, VcsRepositoryId), { name: "repository_id" }),
		kind: PG.brand(PG.text, RepoScanFindingKind),
		ruleId: PG.column(PG.text, { name: "rule_id" }),
		title: PG.text,
		description: PG.nullable(PG.text),
		severity: PG.brand(PG.text, AdvisorySeverity),
		filePath: PG.column(PG.text, { name: "file_path" }),
		startLine: PG.column(PG.nullable(PG.int4), { name: "start_line" }),
		endLine: PG.column(PG.nullable(PG.int4), { name: "end_line" }),
		commitSha: PG.column(PG.nullable(PG.brand(PG.text, GitCommitSha)), { name: "commit_sha" }),
		authoredAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "authored_at" }),
		fingerprint: PG.nullable(PG.text),
		resolution: PG.nullable(PG.text),
		resourceType: PG.column(PG.nullable(PG.text), { name: "resource_type" }),
		resource: PG.nullable(PG.text),
		primaryUrl: PG.column(PG.nullable(PG.text), { name: "primary_url" }),
		status: PG.column(PG.brand(PG.text, RepoScanFindingStatus), { default: "open" }),
		firstSeenScanId: PG.column(PG.brand(PG.text, RepoScanId), { name: "first_seen_scan_id" }),
		lastSeenScanId: PG.column(PG.brand(PG.text, RepoScanId), { name: "last_seen_scan_id" }),
		firstSeenSha: PG.column(PG.brand(PG.text, GitCommitSha), { name: "first_seen_sha" }),
		lastSeenSha: PG.column(PG.brand(PG.text, GitCommitSha), { name: "last_seen_sha" }),
		fixedScanId: PG.column(PG.nullable(PG.brand(PG.text, RepoScanId)), { name: "fixed_scan_id" }),
		fixedSha: PG.column(PG.nullable(PG.brand(PG.text, GitCommitSha)), { name: "fixed_sha" }),
		statusReason: PG.column(PG.nullable(PG.text), { name: "status_reason" }),
		statusChangedBy: PG.column(PG.nullable(PG.brand(PG.text, UserId)), { name: "status_changed_by" }),
		statusChangedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "status_changed_at" }),
		createdAt: PG.column(PG.timestamptzMillis, { name: "created_at" }),
		updatedAt: PG.column(PG.timestamptzMillis, { name: "updated_at" }),
	},
	primaryKey: ["id"],
	indexes: [
		PG.index("repo_scan_findings_org_kind_status_idx", ["orgId", "kind", "status"]),
		PG.index("repo_scan_findings_repo_kind_idx", ["repositoryId", "kind"]),
	],
	tenantColumn: "orgId",
})

export type RepoScanRow = PG.SelectRowOf<typeof RepoScans>
export type RepoScanFindingRow = PG.SelectRowOf<typeof RepoScanFindings>
