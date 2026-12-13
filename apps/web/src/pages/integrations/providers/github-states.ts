/** GitHub's card states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import { githubAuditCategoryStates } from "@maple/domain/github-audit"
import {
	GithubInstallationSelection,
	GithubIntegrationStatus,
	type GithubRepoSummary,
} from "@maple/domain/http"
import type * as Policy from "@maple/domain/policy"
import { Number as Num, Array as Arr, Schema } from "effect"
import { ABSENT, INTEGRATIONS_NOW } from "../fixture-data"
import { MEMBER } from "../detail/piece-states"

type StatusInput = typeof GithubIntegrationStatus.Encoded
type RepoInput = typeof GithubRepoSummary.Encoded
type DiscoveryInput = StatusInput["repositoryDiscovery"]

const decode = Schema.decodeSync(GithubIntegrationStatus)
const encoded = Schema.encodeSync(GithubIntegrationStatus)

export const REPO_SHOP = "0199a005-0000-7000-8000-000000000001"
export const REPO_API = "0199a005-0000-7000-8000-000000000002"
const REPO_WEB = "0199a005-0000-7000-8000-000000000003"
const REPO_DOCS = "0199a005-0000-7000-8000-000000000004"
export const REPO_OLD = "0199a005-0000-7000-8000-000000000005"

const branches = (names: ReadonlyArray<string>) =>
	Arr.map(names, (name, index) => ({ name, isDefault: index === 0 }))

const repo = (id: string, name: string, extra: Partial<RepoInput> = {}): RepoInput => ({
	id,
	fullName: `acme-shop/${name}`,
	htmlUrl: `https://github.com/acme-shop/${name}`,
	isPrivate: false,
	status: "active",
	syncStatus: "ready",
	lastSyncedAt: Num.subtract(INTEGRATIONS_NOW, 600_000),
	lastSyncError: null,
	trackedBranch: "main",
	branches: branches(["main", "release"]),
	prReviewEnabled: false,
	pullRequestsOpened7d: 0,
	...extra,
})

const CONNECTED_BASE: StatusInput = {
	connected: true,
	state: "connected",
	accountLogin: "acme-shop",
	accountType: "organization",
	repositorySelection: "selected",
	ciTracesEnabled: true,
	auditLogEnabled: true,
	auditCategories: githubAuditCategoryStates({}),
	repositoryDiscovery: null,
	repositories: [repo(REPO_SHOP, "shop", { isPrivate: true })],
}

export const GITHUB_CONNECTED = decode(CONNECTED_BASE)

const connected = (extra: Partial<StatusInput>) => decode({ ...encoded(GITHUB_CONNECTED), ...extra })

/** Every sync state, a reviewed repository, a long branch list, one removed repository. */
export const GITHUB_MANY = connected({
	accountType: "user",
	repositorySelection: "all",
	repositories: [
		repo(REPO_SHOP, "shop", { isPrivate: true, prReviewEnabled: true }),
		repo(REPO_API, "api", {
			syncStatus: "backfilling",
			trackedBranch: null,
			branches: branches(["trunk", "a", "b", "c", "d", "e", "f", "g", "h", "feature/search"]),
		}),
		repo(REPO_WEB, "web", { syncStatus: "pending", lastSyncedAt: null }),
		repo(REPO_DOCS, "docs", { syncStatus: "error", lastSyncError: "Repository is empty", branches: [] }),
		repo(REPO_OLD, "legacy", { status: "removed" }),
	],
})

/** Repositories opening pull requests without review, one already reviewed. */
export const GITHUB_REVIEWABLE = connected({
	repositories: [
		repo(REPO_API, "api", { pullRequestsOpened7d: 3 }),
		repo(REPO_SHOP, "shop", { pullRequestsOpened7d: 12 }),
		repo(REPO_WEB, "web"),
		repo(REPO_DOCS, "docs", { prReviewEnabled: true, pullRequestsOpened7d: 4 }),
	],
})

const discovery = (tag: "Pending" | "Failed"): DiscoveryInput =>
	tag === "Pending"
		? { _tag: "Pending", requestId: "discovery-1" }
		: { _tag: "Failed", requestId: "discovery-1", message: "GitHub rate limit exhausted." }

export const GITHUB_STATUSES = {
	connected: GITHUB_CONNECTED,
	many: GITHUB_MANY,
	reviewable: GITHUB_REVIEWABLE,
	empty: connected({ repositories: [] }),
	removedOnly: connected({ repositories: [repo(REPO_OLD, "legacy", { status: "removed" })] }),
	connectedPending: connected({ repositoryDiscovery: discovery("Pending") }),
	connectedFailed: connected({ repositoryDiscovery: discovery("Failed") }),
	auditOff: connected({ auditLogEnabled: false, ciTracesEnabled: false, accountLogin: null }),
	pending: decode({ ...encoded(ABSENT.github), repositoryDiscovery: discovery("Pending") }),
	failedDiscovery: decode({ ...encoded(ABSENT.github), repositoryDiscovery: discovery("Failed") }),
	deactivated: connected({ connected: false, state: "disconnected" }),
	suspended: connected({ connected: false, state: "suspended", accountLogin: null, repositories: [] }),
	absent: ABSENT.github,
} as const

export type GithubStatusName = keyof typeof GITHUB_STATUSES

export const SELECTION = Schema.decodeSync(GithubInstallationSelection)({
	state: "selection-1",
	installations: [
		{
			id: "101",
			accountLogin: "acme-shop",
			accountType: "organization",
			repositorySelection: "selected",
		},
		{ id: "102", accountLogin: "jane-doe", accountType: "user", repositorySelection: "all" },
	],
	needsApproval: ["acme-labs"],
	unavailable: 2,
	installUrl: "https://github.test/apps/maple/installations/new?state=install-1",
})

export const EMPTY_SELECTION = Schema.decodeSync(GithubInstallationSelection)({
	state: "selection-2",
	installations: [],
	needsApproval: [],
	unavailable: 0,
	installUrl: "https://github.test/apps/maple/installations/new?state=install-2",
})

export type GithubCase = Readonly<{
	/** The status answer; absent: still loading. */
	status?: GithubStatusName | "failed"
	grants?: ReadonlyArray<Policy.Permission>
	isStarting?: boolean
	dialog?: "open" | "pending"
	/** The account picker, with one choice's selection in flight. */
	selection?: "full" | "empty"
	selecting?: string
	isRefreshing?: boolean
	/** A switch toggled and saving. */
	saving?: "ciTraces" | "auditLog" | "securityAlerts"
	/** The removed repository's delete confirmation. */
	repoDelete?: "open" | "pending"
	/** A repository's branch popover open, with a search typed. */
	branchOpen?: Readonly<{ repoId: string; query?: string }>
	/** The branch change confirmation, or its save in flight. */
	branchChange?: Readonly<{ repoId: string; branch: string; isSaving: boolean }>
	/** `/sources/new`: the connect flow's Choose step instead of the card. */
	choose?: boolean
	/** The connect flow's review save in flight. */
	isSavingReview?: boolean
}>

export const GITHUB_STATES: ReadonlyArray<readonly [string, GithubCase]> = [
	["loading", {}],
	["failed", { status: "failed" }],
	["not-connected", { status: "absent" }],
	["discovering", { status: "pending" }],
	["discovery-failed", { status: "failedDiscovery" }],
	["connected", { status: "connected" }],
	["connected-member", { status: "connected", grants: MEMBER }],
	["many", { status: "many" }],
	["empty", { status: "empty" }],
	["removed-only", { status: "removedOnly" }],
	["connected-discovering", { status: "connectedPending" }],
	["connected-discovery-failed", { status: "connectedFailed" }],
	["audit-off", { status: "auditOff" }],
	["deactivated", { status: "deactivated" }],
	["suspended", { status: "suspended" }],
	["starting", { status: "connected", isStarting: true }],
	["disconnect-open", { status: "connected", dialog: "open" }],
	["disconnect-pending", { status: "connected", dialog: "pending" }],
	["refreshing", { status: "connected", isRefreshing: true }],
	["picker", { status: "connected", selection: "full" }],
	["picker-selecting", { status: "connected", selection: "full", selecting: "102" }],
	["picker-not-connected", { status: "absent", selection: "full" }],
	["picker-empty", { status: "absent", selection: "empty" }],
	["saving-ci-traces", { status: "connected", saving: "ciTraces" }],
	["saving-audit-log", { status: "connected", saving: "auditLog" }],
	["saving-category", { status: "connected", saving: "securityAlerts" }],
	["repo-delete-open", { status: "many", repoDelete: "open" }],
	["repo-delete-pending", { status: "many", repoDelete: "pending" }],
	["flow-choose-review", { status: "reviewable", choose: true }],
	["flow-choose-review-saving", { status: "reviewable", choose: true, isSavingReview: true }],
	["flow-choose-review-member", { status: "reviewable", choose: true, grants: MEMBER }],
	["flow-choose-all-reviewed", { status: "many", choose: true }],
	["branch-open", { status: "connected", branchOpen: { repoId: REPO_SHOP } }],
	["branch-search", { status: "many", branchOpen: { repoId: REPO_API, query: "feat" } }],
	["branch-search-none", { status: "many", branchOpen: { repoId: REPO_API, query: "zzz" } }],
	[
		"branch-confirm",
		{ status: "connected", branchChange: { repoId: REPO_SHOP, branch: "release", isSaving: false } },
	],
	[
		"branch-saving",
		{ status: "connected", branchChange: { repoId: REPO_SHOP, branch: "release", isSaving: true } },
	],
]
