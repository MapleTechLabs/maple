/** Code Review fixture answers both page versions are drawn from (baselines, native tests, the lab). */
import { CodeReviewAnalytics, GithubIntegrationStatus, VcsRepositoryId } from "@maple/domain/http"
import { Number as Num, Array as Arr, Schema } from "effect"

export const ORG = "org_acme"

/** 1 October 2026, noon UTC. */
export const NOW = Date.UTC(2026, 9, 1, 12)
export const WINDOW = { startTime: "2026-09-01 12:00:00", endTime: "2026-10-01 12:00:00" }

const repoId = (index: number) =>
	Schema.decodeSync(VcsRepositoryId)(`00000c01-0000-4000-8000-00000000000${Num.increment(index)}`)

export const CHECKOUT = repoId(0)
export const PAYMENTS = repoId(1)

/** The GitHub installation with `repositories`, in order (ids end in 1, 2, ...). */
export const githubStatusOf = (
	repositories: ReadonlyArray<{ name: string; reviewed: boolean; pullRequests?: number }>,
) =>
	Schema.decodeUnknownSync(GithubIntegrationStatus)({
		connected: true,
		state: "connected",
		accountLogin: "acme-shop",
		accountType: "organization",
		repositorySelection: "selected",
		ciTracesEnabled: true,
		auditLogEnabled: true,
		repositoryDiscovery: null,
		repositories: Arr.map(repositories, (repo, index) => ({
			id: repoId(index),
			fullName: `acme-shop/${repo.name}`,
			htmlUrl: `https://github.com/acme-shop/${repo.name}`,
			isPrivate: true,
			status: "active",
			syncStatus: "ready",
			lastSyncedAt: null,
			lastSyncError: null,
			trackedBranch: null,
			branches: [],
			prReviewEnabled: repo.reviewed,
			pullRequestsOpened7d: repo.pullRequests ?? 0,
		})),
	})

export const GITHUB = githubStatusOf([
	{ name: "checkout", reviewed: true },
	{ name: "payments", reviewed: true },
	{ name: "docs", reviewed: false },
])

/** Two repositories with review off opened 40 pull requests this week: the opportunity. */
export const GITHUB_ACTIVE = githubStatusOf([
	{ name: "checkout", reviewed: true, pullRequests: 18 },
	{ name: "payments", reviewed: false, pullRequests: 34 },
	{ name: "docs", reviewed: false, pullRequests: 6 },
	{ name: "web", reviewed: false },
])

/** Connected, review off everywhere, no pull requests this week. */
export const GITHUB_QUIET = githubStatusOf([
	{ name: "checkout", reviewed: false },
	{ name: "payments", reviewed: false },
])

export const GITHUB_NOT_CONNECTED = Schema.decodeSync(GithubIntegrationStatus)({
	...Schema.encodeSync(GithubIntegrationStatus)(githubStatusOf([])),
	connected: false,
	state: "not_connected",
})

const zeroTotals = {
	pullRequests: 0,
	reviews: 0,
	completedReviews: 0,
	failedReviews: 0,
	skippedReviews: 0,
	findings: 0,
	criticalFindings: 0,
	resolvedFindings: 0,
	dismissedFindings: 0,
	repositoriesWithFindings: 0,
	mergedPullRequests: 0,
	avgReviewSeconds: null,
	avgMergeSeconds: null,
	avgConfidence: null,
	avgScore: null,
	inputTokens: 0,
	outputTokens: 0,
}

const DAY = 86_400_000

/** Nothing reviewed in the window. */
export const NO_ANALYTICS = Schema.decodeSync(CodeReviewAnalytics)({
	bucketSeconds: 86_400,
	current: zeroTotals,
	previous: zeroTotals,
	series: Arr.map(Arr.range(1, 4), (day) => ({
		bucket: Num.subtract(NOW, Num.multiply(day, DAY)),
		reviews: 0,
		pullRequests: 0,
		critical: 0,
		warn: 0,
		info: 0,
	})),
	categories: [],
	verdicts: { clean: 0, issues: 0, notApplicable: 0 },
	repositories: [],
	authors: [],
})

/** A busy month: every card has rows. */
export const ANALYTICS = Schema.decodeSync(CodeReviewAnalytics)({
	bucketSeconds: 86_400,
	current: {
		pullRequests: 42,
		reviews: 57,
		completedReviews: 53,
		failedReviews: 2,
		skippedReviews: 2,
		findings: 31,
		criticalFindings: 3,
		resolvedFindings: 18,
		dismissedFindings: 4,
		repositoriesWithFindings: 2,
		mergedPullRequests: 30,
		avgReviewSeconds: 94,
		avgMergeSeconds: 52_200,
		avgConfidence: 7.6,
		avgScore: 83.4,
		inputTokens: 1_250_000,
		outputTokens: 84_000,
	},
	previous: {
		...zeroTotals,
		pullRequests: 35,
		reviews: 48,
		findings: 22,
		avgMergeSeconds: 61_000,
	},
	series: Arr.map(Arr.range(1, 4), (day) => ({
		bucket: Num.subtract(NOW, Num.multiply(day, DAY)),
		reviews: Num.sum(10, day),
		pullRequests: Num.sum(8, day),
		critical: Num.remainder(day, 2),
		warn: Num.increment(day),
		info: 2,
	})),
	categories: [
		{ category: "correctness", findings: 14 },
		{ category: "security", findings: 9 },
		{ category: "tests", findings: 8 },
	],
	verdicts: { clean: 21, issues: 29, notApplicable: 3 },
	repositories: [
		{ repositoryId: CHECKOUT, fullName: "acme-shop/checkout", reviews: 40, findings: 25 },
		{ repositoryId: PAYMENTS, fullName: "acme-shop/payments", reviews: 17, findings: 6 },
	],
	authors: [
		{ author: "ada-l", pullRequests: 20, findings: 12 },
		{ author: "grace-h", pullRequests: 14, findings: 11 },
		{ author: "linus-t", pullRequests: 8, findings: 8 },
	],
})
