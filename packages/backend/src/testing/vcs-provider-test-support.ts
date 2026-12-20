import { Effect, Stream } from "effect"
import type { VcsProviderClient } from "@maple/backend/services/integrations/vcs/VcsProviderClient"

const unused = () => Effect.die("This VcsProviderClient call is not used by this test")

/** A GitHub provider whose every call dies: spread it and override the calls a test makes. */
export const unusedVcsProvider: VcsProviderClient = {
	id: "github",
	reviewerMention: "@maple-review-bot",
	webhookSignatureHeader: "x-hub-signature-256",
	webhookToJobs: unused,
	fetchRepositories: unused,
	fetchCommits: unused,
	fetchBranches: unused,
	fetchCommit: unused,
	fetchPullRequests: unused,
	fetchRefusedPushes: unused,
	fetchPullRequest: unused,
	fetchPullRequestFiles: unused,
	fetchReviewThreads: unused,
	hideEarlierComments: unused,
	resolveReviewThread: unused,
	unresolveReviewThread: unused,
	fetchChangesSince: unused,
	fetchPullRequestHead: unused,
	postPullRequestReply: unused,
	reactToComment: unused,
	fetchCommenterPermission: unused,
	commitFiles: unused,
	fetchPullRequestContext: unused,
	publishPullRequestReview: unused,
	withdrawPullRequestApprovals: unused,
	writePullRequestCheck: unused,
	writePullRequestSummaryComment: unused,
	searchCode: unused,
	repositorySizeBytes: unused,
	resolveRef: unused,
	fetchCloneCredentials: unused,
	fetchTreeFiles: unused,
	fetchBlobText: unused,
	fetchSourceFile: unused,
	fetchWorkflowJobAnnotations: unused,
	canReadRuleSuites: unused,
	canReadWorkflowLogs: unused,
	fetchBillingUsage: unused,
	streamWorkflowJobLog: () => Stream.die("VcsProviderClient.streamWorkflowJobLog is not used by this test"),
	installationSettingsUrl: (installation) =>
		`https://github.com/settings/installations/${installation.externalInstallationId}`,
}
