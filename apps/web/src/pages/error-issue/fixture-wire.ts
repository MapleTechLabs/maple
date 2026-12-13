/** The error issue page's wire fixtures: one surging, regressed error issue and its panels' reads. */
import type { SymbolicatedStack } from "@maple/domain/errors/js-stack"
import { githubAuditCategoryStates } from "@maple/domain/github-audit"
import {
	ErrorIssueAffectedUsersResponse,
	ErrorIssueEventsResponse,
	ErrorIssueId,
	ErrorIssuePullRequestsResponse,
	ErrorIssueVerificationsResponse,
	GithubIntegrationStatus,
	IssueEscalationAttemptsResponse,
	VcsPullRequestsResponse,
} from "@maple/domain/http"
import {
	encodePublicId,
	type V2AnomalyIncident,
	V2ErrorIssueDetail,
	type V2Investigation,
} from "@maple/domain/http/v2"
import { Number as Num, DateTime, Array as Arr, Schema, String as Str } from "effect"
import { anomalyIncident } from "../anomalies/fixture-wire"
import { hubInvestigation } from "../errors/hub-fixture-wire"

export const ISSUE_UUID = "0199a004-0000-7000-8000-000000000001"
export const ISSUE_ID = Schema.decodeSync(ErrorIssueId)(ISSUE_UUID)
export const ISSUE_PUBLIC_ID = encodePublicId("iss", ISSUE_UUID)
/** 2026-11-01 12:00 UTC: the window's end and the page's clock. */
export const ISSUE_NOW = Date.UTC(2026, 10, 1, 12)
const WINDOW_MS = Num.multiply(Num.multiply(Num.multiply(12, 60), 60), 1000)
const BUCKETS = 48
const BUCKET_MS = Num.divideUnsafe(WINDOW_MS, BUCKETS)

const warehouseTime = (ms: number) =>
	Str.replace("T", " ")(Str.slice(0, 19)(DateTime.formatIso(DateTime.makeUnsafe(ms))))
/** The default 12h window, in warehouse format (UTC). */
export const ISSUE_WINDOW = {
	startTime: warehouseTime(Num.subtract(ISSUE_NOW, WINDOW_MS)),
	endTime: warehouseTime(ISSUE_NOW),
}

/** A low steady rate that climbs into a surge over the last two hours. */
const timeseries = Arr.makeBy(BUCKETS, (i) => ({
	bucket: DateTime.formatIso(
		DateTime.makeUnsafe(Num.sum(Num.subtract(ISSUE_NOW, WINDOW_MS), Num.multiply(i, BUCKET_MS))),
	),
	count:
		i < 40
			? Num.sum(4, Num.remainder(Num.multiply(i, 7), 9))
			: Num.sum(30, Num.multiply(Num.subtract(i, 40), 22)),
}))

const SAMPLE_USERS = ["usr_8f2k1", "usr_02mxq", null, "usr_tl91c", "usr_8f2k1"]

const BASE = {
	id: ISSUE_PUBLIC_ID,
	object: "error_issue",
	kind: "error",
	fingerprint_hash: "12660752272409977512",
	service_name: "subscriptions-api",
	exception_type: "TypeError",
	exception_message: "Cannot read properties of undefined (reading 'plan')",
	error_label: "TypeError",
	top_frame: "at <anonymous> (/app/apps/subscriptions-api/dist/bundle/server.js)",
	workflow_state: "triage",
	priority: 1,
	severity: "high",
	severity_source: "manual",
	source_ref: null,
	assigned_actor: null,
	lease_holder: null,
	lease_expires_at: null,
	claimed_at: null,
	notes: null,
	first_seen_at: "2026-10-28T09:12:00.000Z",
	last_seen_at: "2026-11-01T11:58:00.000Z",
	occurrence_count: 18_432,
	resolved_at: null,
	last_resolved_at: "2026-10-30T16:00:00.000Z",
	last_regressed_at: "2026-11-01T10:04:00.000Z",
	regression_count: 2,
	resolved_versions: [],
	snooze_until: null,
	archived_at: null,
	has_open_incident: true,
	comment_count: 0,
	open_pull_request_count: 0,
	merged_pull_request_count: 0,
	timeseries,
	sample_traces: Arr.map([3, 9, 14, 26, 41, 55, 63], (minutesAgo, i) => ({
		trace_id: `4bf92f3577b34da6a3ce929d0e0e47${Str.padStart(2, "0")(String(Num.sum(36, i)))}`,
		span_id: `00f067aa0ba902b${i}`,
		service_name: "subscriptions-api",
		timestamp: DateTime.formatIso(
			DateTime.makeUnsafe(Num.subtract(ISSUE_NOW, Num.multiply(minutesAgo, 60_000))),
		),
		exception_message: "Cannot read properties of undefined (reading 'plan')",
		duration_micros: Num.sum(18_400, Num.multiply(i, 2_100)),
		deployment_environment: i === 3 ? "staging" : "production",
		service_version: i < 3 ? "2026.11.01-4f1c2a9" : "2026.10.30-b81e0d4",
		user_id: SAMPLE_USERS[Num.remainder(i, SAMPLE_USERS.length)] ?? null,
	})),
	incidents: [
		{
			id: encodePublicId("einc", "0199a006-0000-7000-8000-000000000002"),
			object: "error_incident",
			issue_id: ISSUE_PUBLIC_ID,
			status: "open",
			reason: "regression",
			first_triggered_at: "2026-11-01T10:04:00.000Z",
			last_triggered_at: "2026-11-01T11:58:00.000Z",
			resolved_at: null,
			occurrence_count: 1_082,
		},
		{
			id: encodePublicId("einc", "0199a006-0000-7000-8000-000000000001"),
			object: "error_incident",
			issue_id: ISSUE_PUBLIC_ID,
			status: "resolved",
			reason: "first_seen",
			first_triggered_at: "2026-11-01T01:10:00.000Z",
			last_triggered_at: "2026-11-01T02:00:00.000Z",
			resolved_at: "2026-11-01T02:30:00.000Z",
			occurrence_count: 41,
		},
	],
	environments: [
		{ name: "production", count: 1_104 },
		{ name: "staging", count: 96 },
	],
	latest_stacktrace: Arr.join(
		[
			"TypeError: Cannot read properties of undefined (reading 'plan')",
			"    at resolvePlan (/app/apps/subscriptions-api/src/billing/plan.ts:42:28)",
			"    at SubscriptionService.renew (/app/apps/subscriptions-api/src/billing/subscription-service.ts:118:19)",
			"    at async handleRenewal (/app/apps/subscriptions-api/src/routes/renewals.ts:31:5)",
			"    at async /app/node_modules/hono/dist/compose.js:30:17",
		],
		"\n",
	),
}

/** The fixture issue as the v2 detail answers it, with `overrides` on its wire fields. */
export const issueDetail = (overrides: Readonly<Record<string, unknown>> = {}): V2ErrorIssueDetail =>
	Schema.decodeUnknownSync(V2ErrorIssueDetail)({ ...BASE, ...overrides })

/** Samples that carry no release and no user, as before either is set up. */
export const NO_CONTEXT = {
	sample_traces: Arr.map(BASE.sample_traces, (trace) => ({
		...trace,
		service_version: null,
		user_id: null,
	})),
}

const holder = {
	id: encodePublicId("actor", "0199a005-0000-7000-8000-000000000001"),
	type: "agent",
	user_id: null,
	agent_name: "triage-bot",
	model: "claude-opus",
	capabilities: [],
	last_active_at: null,
}

/** Held by an agent for five more minutes of its fifteen. */
export const HELD = {
	workflow_state: "in_progress",
	lease_holder: holder,
	lease_expires_at: "2026-11-01T12:05:00.000Z",
	claimed_at: "2026-11-01T11:50:00.000Z",
}
export const MERGED = { merged_into_issue_id: encodePublicId("iss", "0199a004-0000-7000-8000-000000000002") }
export const IN_PROGRESS = { workflow_state: "in_progress" }
export const DONE = {
	workflow_state: "done",
	resolved_versions: ["2026.11.01-4f1c2a9", "2026.11.02-0aa1b2c"],
}
export const ALERT_KIND = {
	kind: "alert",
	exception_type: "",
	exception_message: "",
	error_label: "p95 latency above 800ms",
	top_frame: "",
	severity: "critical",
	source_ref: {
		ruleId: "0199a009-0000-7000-8000-000000000001",
		signalType: "latency",
		groupKey: "checkout-api",
	},
	sample_traces: [],
	latest_stacktrace: null,
}
/** Quiet in the window, no samples and no incidents. */
export const QUIET = { timeseries: [], sample_traces: [], incidents: [], environments: [] }

// The source map states of the newest stack trace.

const MINIFIED_STACK = Arr.join(
	[
		"TypeError: Cannot read properties of undefined (reading 'plan')",
		"    at Kc (https://app.acme.dev/assets/index-Bx81.js:1:48213)",
		"    at Object.renew (https://app.acme.dev/assets/index-Bx81.js:1:51877)",
		"    at Ln (https://app.acme.dev/assets/vendor-9d2c.js:2:10442)",
		"    at Pn (https://app.acme.dev/assets/vendor-9d2c.js:2:10661)",
		"    at async Wd (https://app.acme.dev/assets/index-Bx81.js:1:60115)",
	],
	"\n",
)
const rawLines = Arr.drop(Str.split(MINIFIED_STACK, "\n"), 1)

const frame = (
	index: number,
	fields: Readonly<{
		function: string | null
		file: string
		line: number
		column: number
		in_app: boolean
		resolved: boolean
		context?: Readonly<{ pre: ReadonlyArray<string>; line: string; post: ReadonlyArray<string> }>
	}>,
) => ({
	raw: Str.trim(rawLines[index] ?? ""),
	function: fields.function,
	file: fields.file,
	line: fields.line,
	column: fields.column,
	in_app: fields.in_app,
	resolved: fields.resolved,
	context: fields.context ?? null,
})

const topFrames = [
	frame(0, {
		function: "resolvePlan",
		file: "src/billing/plan.ts",
		line: 47,
		column: 28,
		in_app: true,
		resolved: true,
	}),
	frame(1, {
		function: "SubscriptionService.renew",
		file: "src/billing/subscription-service.ts",
		line: 118,
		column: 19,
		in_app: true,
		resolved: true,
	}),
]

const RESOLVED_STACK: SymbolicatedStack = {
	status: "resolved",
	frames: [
		...topFrames,
		frame(2, {
			function: "dispatch",
			file: "node_modules/hono/dist/compose.js",
			line: 30,
			column: 17,
			in_app: false,
			resolved: true,
		}),
		frame(3, {
			function: "Hono.fetch",
			file: "node_modules/hono/dist/hono-base.js",
			line: 188,
			column: 23,
			in_app: false,
			resolved: true,
		}),
		frame(4, {
			function: "handleRenewal",
			file: "src/routes/renewals.ts",
			line: 31,
			column: 5,
			in_app: true,
			resolved: true,
		}),
	],
	missing: [],
}

const PARTIAL_STACK: SymbolicatedStack = {
	status: "partial",
	frames: [
		...topFrames,
		frame(2, {
			function: "Ln",
			file: "https://app.acme.dev/assets/vendor-9d2c.js",
			line: 2,
			column: 10442,
			in_app: false,
			resolved: false,
		}),
	],
	missing: ["https://app.acme.dev/assets/vendor-9d2c.js"],
}

const MISSING_MAP_STACK: SymbolicatedStack = {
	status: "missing_map",
	frames: Arr.map(rawLines, (raw) => ({
		raw: Str.trim(raw),
		function: null,
		file: null,
		line: null,
		column: null,
		in_app: true,
		resolved: false,
		context: null,
	})),
	missing: ["https://app.acme.dev/assets/index-Bx81.js"],
}

export const STACKS = ["raw", "resolved", "partial", "missing_map"] as const
export type StackState = (typeof STACKS)[number]

/** The detail fields of a stack state; `raw` is an API with no symbolicated stack. */
export const stackOf = (state: StackState): Readonly<Record<string, unknown>> =>
	state === "raw"
		? {}
		: {
				latest_stacktrace: MINIFIED_STACK,
				latest_stack:
					state === "resolved"
						? RESOLVED_STACK
						: state === "partial"
							? PARTIAL_STACK
							: MISSING_MAP_STACK,
			}

// The panels' reads.

export const AFFECTED_USERS = new ErrorIssueAffectedUsersResponse({
	affectedUsers: 214,
	hitsWithUser: 1_031,
	hits: 1_200,
	users: Arr.map(["usr_8f2k1", "usr_02mxq", "usr_tl91c"], (userId, i) => ({
		userId,
		hits: Num.subtract(42, Num.multiply(i, 11)),
		lastSeenMs: Num.subtract(ISSUE_NOW, Num.multiply(Num.increment(i), 300_000)),
	})),
	attributed: true,
})

export const UNATTRIBUTED_USERS = new ErrorIssueAffectedUsersResponse({
	affectedUsers: 0,
	hitsWithUser: 0,
	hits: 0,
	users: [],
	attributed: false,
})

const person = {
	id: encodePublicId("actor", "0199a005-0000-7000-8000-000000000002"),
	type: "user",
	user_id: "user_2abc",
	agent_name: null,
	model: null,
	capabilities: [],
	last_active_at: null,
}

const event = (
	n: number,
	type: string,
	createdAt: string,
	fields: Readonly<Record<string, unknown>> = {},
) => ({
	id: `0199a008-0000-7000-8000-00000000000${n}`,
	issueId: ISSUE_UUID,
	actor: null,
	type,
	fromState: null,
	toState: null,
	payload: {},
	createdAt,
	...fields,
})

type WireActor = Readonly<{
	type: string
	user_id: string | null
	agent_name: string | null
	model: string | null
	capabilities: ReadonlyArray<string>
	last_active_at: string | null
}>

const toActor = (wire: WireActor, uuid: string) => ({
	id: uuid,
	type: wire.type,
	userId: wire.user_id,
	agentName: wire.agent_name,
	model: wire.model,
	capabilities: wire.capabilities,
	lastActiveAt: wire.last_active_at,
})

export const EVENTS = Schema.decodeUnknownSync(ErrorIssueEventsResponse)({
	events: [
		event(1, "created", "2026-10-28T09:12:00.000Z"),
		event(2, "state_change", "2026-11-01T10:10:00.000Z", {
			actor: toActor(person, "0199a005-0000-7000-8000-000000000002"),
			fromState: "triage",
			toState: "in_progress",
		}),
		event(3, "agent_note", "2026-11-01T10:20:00.000Z", {
			actor: toActor(holder, "0199a005-0000-7000-8000-000000000001"),
			payload: { body: "The plan lookup misses trial accounts. Looking at **resolvePlan**." },
		}),
		event(4, "agent_note", "2026-11-01T10:22:00.000Z", {
			actor: toActor(holder, "0199a005-0000-7000-8000-000000000001"),
			payload: { body: "Trial accounts have no active subscription." },
		}),
		event(5, "comment", "2026-11-01T10:40:00.000Z", {
			actor: toActor(person, "0199a005-0000-7000-8000-000000000002"),
			payload: { body: "Thanks, a fix is on the way." },
		}),
		event(6, "severity_change", "2026-11-01T10:45:00.000Z", {
			payload: { from: "medium", to: "high", source: "ai", confidence: "high" },
		}),
		event(7, "pr_linked", "2026-11-01T11:00:00.000Z", {
			payload: { repoFullName: "acme/subscriptions", number: 412, source: "agent" },
		}),
	],
})

export const ESCALATIONS = Schema.decodeSync(IssueEscalationAttemptsResponse)({
	attempts: [
		{
			id: "0199a00a-0000-7000-8000-000000000001",
			issueId: ISSUE_UUID,
			investigationId: null,
			severity: "high",
			source: "manual",
			reason: "severity_set",
			status: "sent",
			attempts: 1,
			skipReason: null,
			deliveries: [
				{
					destinationId: "0199a00b-0000-7000-8000-000000000001",
					destinationName: "#oncall",
					status: "delivered",
					error: null,
				},
			],
			createdAt: "2026-11-01T10:46:00.000Z",
			processedAt: "2026-11-01T10:46:02.000Z",
		},
	],
})

export const NO_EVENTS = new ErrorIssueEventsResponse({ events: [] })
export const NO_ESCALATIONS = new IssueEscalationAttemptsResponse({ attempts: [] })

const PULL_REQUEST = {
	id: "0199a007-0000-7000-8000-000000000001",
	issueId: ISSUE_UUID,
	provider: "github",
	repoFullName: "acme/subscriptions",
	number: 412,
	url: "https://github.com/acme/subscriptions/pull/412",
	title: "Fall back to the trial plan when there is no subscription",
	authorLogin: "sam",
	state: "open",
	mergedAt: null,
	mergeCommitSha: null,
	linkSource: "agent",
	linkedByActor: null,
	createdAt: "2026-11-01T11:00:00.000Z",
}

export const PULL_REQUESTS = Schema.decodeUnknownSync(ErrorIssuePullRequestsResponse)({
	pullRequests: [PULL_REQUEST],
	suggestedRepository: "acme/subscriptions",
})
export const NO_PULL_REQUESTS = new ErrorIssuePullRequestsResponse({
	pullRequests: [],
	suggestedRepository: null,
})

export const VERIFICATIONS = Schema.decodeSync(ErrorIssueVerificationsResponse)({
	verifications: [
		{
			id: "0199a00c-0000-7000-8000-000000000001",
			issueId: ISSUE_UUID,
			pullRequestId: PULL_REQUEST.id,
			status: "waiting",
			mergedAt: "2026-11-01T11:30:00.000Z",
			verifyAfter: "2026-11-01T17:30:00.000Z",
			baselineVersions: [],
			baselineOccurrenceCount: 240,
			baselineRatePerHour: 12.5,
			postMergeOccurrenceCount: 0,
			investigationId: null,
			verdict: null,
			verdictNote: null,
			attempt: 1,
			createdAt: "2026-11-01T11:30:00.000Z",
			updatedAt: "2026-11-01T11:30:00.000Z",
		},
	],
})
export const NO_VERIFICATIONS = new ErrorIssueVerificationsResponse({ verifications: [] })

export const INVESTIGATIONS: ReadonlyArray<V2Investigation> = [hubInvestigation(ISSUE_PUBLIC_ID)]

/** A detector incident linked to this issue, open. */
export const ANOMALIES: ReadonlyArray<V2AnomalyIncident> = [
	anomalyIncident({
		signal_type: "error_spike",
		error_issue_id: ISSUE_PUBLIC_ID,
		service_name: "subscriptions-api",
		first_triggered_at: "2026-11-01T10:05:00.000Z",
		last_triggered_at: "2026-11-01T11:55:00.000Z",
	}),
]

const repository = (name: string, index: number) => ({
	id: `0199a00d-0000-7000-8000-00000000000${index}`,
	fullName: name,
	htmlUrl: `https://github.com/${name}`,
	isPrivate: false,
	status: "active",
	syncStatus: "ready",
	lastSyncedAt: null,
	lastSyncError: null,
	trackedBranch: "main",
	branches: [{ name: "main", isDefault: true }],
	prReviewEnabled: false,
	pullRequestsOpened7d: 0,
})

export const GITHUB_CONNECTED = Schema.decodeUnknownSync(GithubIntegrationStatus)({
	connected: true,
	state: "connected",
	accountLogin: "acme",
	accountType: "organization",
	repositorySelection: "all",
	ciTracesEnabled: true,
	auditLogEnabled: true,
	auditCategories: githubAuditCategoryStates({}),
	repositoryDiscovery: null,
	repositories: [repository("acme/subscriptions", 1), repository("acme/web", 2)],
})

export const GITHUB_DISCONNECTED = Schema.decodeSync(GithubIntegrationStatus)({
	connected: false,
	state: "not_connected",
	accountLogin: null,
	accountType: null,
	repositorySelection: null,
	ciTracesEnabled: true,
	auditLogEnabled: true,
	auditCategories: githubAuditCategoryStates({}),
	repositoryDiscovery: null,
	repositories: [],
})

export const VCS_PULL_REQUESTS = Schema.decodeSync(VcsPullRequestsResponse)({
	repository: "acme/subscriptions",
	pullRequests: [
		{
			number: 412,
			title: "Fall back to the trial plan when there is no subscription",
			url: "https://github.com/acme/subscriptions/pull/412",
			authorLogin: "sam",
			state: "open",
			headRef: "fix/trial-plan",
			baseRef: "main",
			isDraft: false,
			updatedAtMs: Num.subtract(ISSUE_NOW, 3_600_000),
			mergedAtMs: null,
			mergeCommitSha: null,
		},
		{
			number: 408,
			title: "Cache the plan catalog",
			url: "https://github.com/acme/subscriptions/pull/408",
			authorLogin: "jo",
			state: "merged",
			headRef: "perf/catalog-cache",
			baseRef: "main",
			isDraft: false,
			updatedAtMs: Num.subtract(ISSUE_NOW, 86_400_000),
			mergedAtMs: Num.subtract(ISSUE_NOW, 86_400_000),
			mergeCommitSha: "4f1c2a9",
		},
	],
})
