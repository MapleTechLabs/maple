import { Effect, Stream } from "effect"
import type { VcsProviderClient } from "@maple/backend/services/integrations/vcs/VcsProviderClient"

const unused = (method: string) => () => Effect.die(`VcsProviderClient.${method} is not used by this test`)

/** A GitHub provider whose every call dies: spread it and override the calls a test makes. */
export const unusedVcsProvider: VcsProviderClient = {
	id: "github",
	reviewerMention: "@maple-review-bot",
	webhookSignatureHeader: "x-hub-signature-256",
	webhookToJobs: unused("webhookToJobs"),
	fetchRepositories: unused("fetchRepositories"),
	fetchCommits: unused("fetchCommits"),
	fetchBranches: unused("fetchBranches"),
	fetchCommit: unused("fetchCommit"),
	fetchPullRequests: unused("fetchPullRequests"),
	fetchRefusedPushes: unused("fetchRefusedPushes"),
	fetchPullRequest: unused("fetchPullRequest"),
	fetchPullRequestFiles: unused("fetchPullRequestFiles"),
	fetchReviewThreads: unused("fetchReviewThreads"),
	hideEarlierComments: unused("hideEarlierComments"),
	resolveReviewThread: unused("resolveReviewThread"),
	fetchChangesSince: unused("fetchChangesSince"),
	fetchPullRequestHead: unused("fetchPullRequestHead"),
	postPullRequestReply: unused("postPullRequestReply"),
	reactToComment: unused("reactToComment"),
	fetchCommenterPermission: unused("fetchCommenterPermission"),
	commitFiles: unused("commitFiles"),
	fetchPullRequestContext: unused("fetchPullRequestContext"),
	publishPullRequestReview: unused("publishPullRequestReview"),
	withdrawPullRequestApprovals: unused("withdrawPullRequestApprovals"),
	writePullRequestCheck: unused("writePullRequestCheck"),
	writePullRequestSummaryComment: unused("writePullRequestSummaryComment"),
	searchCode: unused("searchCode"),
	repositorySizeBytes: unused("repositorySizeBytes"),
	resolveRef: unused("resolveRef"),
	fetchCloneCredentials: unused("fetchCloneCredentials"),
	fetchTreeFiles: unused("fetchTreeFiles"),
	fetchBlobText: unused("fetchBlobText"),
	fetchSourceFile: unused("fetchSourceFile"),
	fetchWorkflowJobAnnotations: unused("fetchWorkflowJobAnnotations"),
	canReadRuleSuites: unused("canReadRuleSuites"),
	canReadWorkflowLogs: unused("canReadWorkflowLogs"),
	fetchBillingUsage: unused("fetchBillingUsage"),
	streamWorkflowJobLog: () => Stream.die("VcsProviderClient.streamWorkflowJobLog is not used by this test"),
	installationSettingsUrl: (installation) =>
		`https://github.com/settings/installations/${installation.externalInstallationId}`,
}
