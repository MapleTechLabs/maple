import type { CoverageBaseline } from "./effect-coverage.ts"

// Reviewed 2026-12-22. Lower or delete an entry once the code improves; raise one only after review.
export const COVERAGE_BASELINE: CoverageBaseline = {
	factories: [
		{
			id: "packages/backend-alerting/src/services/alerts/alert-scheduler.ts#makeAlertScheduler",
			lines: 1200,
			reason: "Claims, evaluates and settles a tick; AlertEvaluation itself shows as 90 lines.",
		},
		{
			id: "packages/backend-errors/src/services/errors/error-org-evaluation.ts#makeErrorOrgEvaluation",
			lines: 1042,
			reason: "One org's whole errors tick in a single generator behind ErrorTick.",
		},
		{
			id: "packages/backend-pr-review/src/services/pr-review/review-admission.ts#makeReviewAdmission",
			lines: 970,
			reason: "Admission, supersession and kickoff of PrReviewService share one closure.",
		},
		{
			id: "packages/backend-alerting/src/services/alerts/alert-delivery-worker.ts#makeAlertDeliveryWorker",
			lines: 878,
			reason: "Claiming, sending and settling deliveries for AlertDelivery.",
		},
		{
			id: "packages/backend-alerting/src/services/alerts/pg-workflow-engine.ts#runClaimedWorkflow",
			lines: 874,
			reason: "The Postgres workflow engine is built inside the function that runs one claim.",
		},
		{
			id: "apps/ai/src/chat/turn-runner.ts#runChatSessionTurn",
			lines: 869,
			reason: "A chat turn from admission to persistence in one function.",
		},
		{
			id: "packages/backend-integrations/src/services/integrations/oauth/connection-helpers.ts#makeOAuthConnectionHelpers",
			lines: 776,
			reason: "Token lifecycle shared by five OAuth services.",
		},
		{
			id: "packages/backend-alerting/src/services/alerts/alert-incident-notifications.ts#makeAlertIncidentNotifications",
			lines: 757,
			reason: "Notification planning shared by AlertsService and AlertIncidentLifecycle.",
		},
		{
			id: "apps/ai/src/mcp/tools/search-traces.ts#registerSearchTracesTool",
			lines: 719,
			reason: "Tool schema, query and rendering in one registration.",
		},
		{
			id: "packages/backend-alerting/src/services/alerts/anomaly/detector-inputs.ts#makeDetectorInputs",
			lines: 718,
			reason: "Every detector's warehouse reads for AnomalyDetectionService.",
		},
	],
	reviewedOptionalReads: [
		{
			service: "OrgMembershipService",
			from: "packages/backend-core",
			reads: 2,
			reason: "Without it the org header is rejected, never ignored.",
		},
		{
			service: "OrganizationRegionService",
			from: "packages/backend-core",
			reads: 1,
			reason: "Without it this deployment serves every organization.",
		},
		{
			service: "DeviceCredentialsService",
			from: "packages/backend-core",
			reads: 1,
			reason: "Without it device proofs always answer 401.",
		},
		{
			service: "IncidentClassifier",
			from: "packages/backend-errors",
			reads: 1,
			reason: "Only some deployments bind a model; without one every incident is investigated.",
		},
		{
			service: "StackSymbolicator",
			from: "packages/backend-errors",
			reads: 3,
			reason: "Needs the source map bucket; without it raw frames are used.",
		},
		{
			service: "WarehouseDeleteClient",
			from: "packages/backend-lifecycle",
			reads: 1,
			reason: "Without it the erasure fails with an error and is retried.",
		},
		{
			service: "VcsSyncQueue",
			from: "packages/backend-pr-review",
			reads: 1,
			reason: "Only debounces a push; without it the review starts at once.",
		},
		{
			service: "CurrentWorkflowMeta",
			from: "packages/backend-alerting",
			reads: 1,
			reason: "Present only inside a workflow run; outside one the clock is used.",
		},
		{
			service: "WorkflowActivityCommitter",
			from: "packages/backend-alerting",
			reads: 2,
			reason: "Present only inside a workflow activity.",
		},
		{
			service: "WorkflowActivityProjection",
			from: "packages/backend-alerting",
			reads: 1,
			reason: "Present only inside a workflow activity.",
		},
		{
			service: "StatusPagePublisher",
			from: "apps/api",
			reads: 2,
			reason: "Without it the page stays queued for the minutely sweep, and the response says so.",
		},
		{
			service: "StatusPagePublisher",
			from: "apps/alerting",
			reads: 1,
			reason: "Needs status page storage; without it the tick logs that it skipped.",
		},
		{
			service: "StatusPageReconciler",
			from: "apps/alerting",
			reads: 1,
			reason: "Needs status page storage; without it the tick logs that it skipped.",
		},
	],
	optionalReads: [
		{
			service: "IntegrationCostLifecycle",
			from: "packages/backend-integrations",
			reads: 4,
			reason: "Cost hooks inside a connection change.",
		},
		{
			service: "IntegrationSecurityLifecycle",
			from: "packages/backend-integrations",
			reads: 2,
			reason: "Security hooks inside a connection change.",
		},
		{
			service: "DetectedIssueWriter",
			from: "packages/backend-integrations",
			reads: 1,
			reason: "Issues raised from vendor webhooks.",
		},
		{
			service: "InvestigationAlertHooks",
			from: "packages/backend-errors",
			reads: 2,
			reason: "Flow wakes and escalation cleanup after a diagnosis.",
		},
		{
			service: "CostBudgetSource",
			from: "packages/backend-alerting",
			reads: 1,
			reason: "Budget rules evaluate to nothing without it.",
		},
		{
			service: "StatusPageStore",
			from: "packages/backend-alerting",
			reads: 1,
			reason: "Edge copies of a removed page stay behind without it.",
		},
		{
			service: "RetentionService",
			from: "packages/backend-core",
			reads: 1,
			reason: "Queries run without the retention horizon.",
		},
		{
			service: "AuditEventSink",
			from: "packages/backend-vcs",
			reads: 1,
			reason: "Provider audit events are dropped.",
		},
		{
			service: "PullRequestCommentSink",
			from: "packages/backend-vcs",
			reads: 1,
			reason: "Pull request comments are dropped.",
		},
		{
			service: "PullRequestChecklistSink",
			from: "packages/backend-vcs",
			reads: 1,
			reason: "Checklist edits are dropped.",
		},
		{
			service: "PullRequestCiApprovalSink",
			from: "packages/backend-vcs",
			reads: 1,
			reason: "CI approvals are dropped.",
		},
		{
			service: "DependencyScanSink",
			from: "packages/backend-vcs",
			reads: 1,
			reason: "Dependency scans are skipped.",
		},
		{
			service: "RepoScanSink",
			from: "packages/backend-vcs",
			reads: 1,
			reason: "Repository scans are skipped.",
		},
		{
			service: "WorkflowEventSink",
			from: "packages/backend-vcs",
			reads: 1,
			reason: "Workflow run events are dropped.",
		},
	],
}
