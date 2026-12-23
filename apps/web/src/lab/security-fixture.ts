import {
	GithubIntegrationStatus,
	SecurityAuditEventsResponse,
	SecurityAuditFindingsResponse,
	SecurityAuditRunDetail,
	SecurityAuditRunsResponse,
	SecurityAuditSettings,
	SecurityAuditTargetsResponse,
	SecurityAuditUnitsResponse,
} from "@maple/domain/http"
import { Number as Num, DateTime, Option, Schema, Array as Arr, Record as Rec } from "effect"

// Security Center fixtures for `/lab/security` and the page scene tests: four targets, one run in
// each state, findings of every verdict. Built relative to `now` so relative times read the same.

const MINUTE = 60_000
const HOUR = Num.multiply(60, MINUTE)
const DAY = Num.multiply(24, HOUR)

export const TARGET_IDS = {
	gateway: "5ec0a0d1-0000-4000-8000-000000000001",
	dashboard: "5ec0a0d1-0000-4000-8000-000000000002",
	billing: "5ec0a0d1-0000-4000-8000-000000000003",
	terraform: "5ec0a0d1-0000-4000-8000-000000000004",
} as const

export const RUN_IDS = {
	gateway: "run_9f3c2a1e7b",
	dashboard: "run_7c1e04b2aa",
	billing: "run_a20f9d63c1",
	terraform: "run_e41b77d012",
	billingCancelled: "run_51be0c9f44",
} as const

/** A deep target kept out of the overview's four, for the stop-reason and live-wave scenarios. */
export const DEEP_TARGET_ID = "5ec0a0d1-0000-4000-8000-000000000005"

export const DEEP_RUN_IDS = {
	incomplete: "run_d33p0a71c2",
	live: "run_d33p1b84e0",
	checking: "run_d33p2c95f1",
	withinLimit: "run_d33p3da6a2",
} as const

const target = (
	id: string,
	repository: string,
	branch: string,
	profile: "deep" | "quick",
	scopePaths: ReadonlyArray<string>,
	now: number,
) => ({
	id,
	repository,
	branch,
	enabled: true,
	profile,
	scopePaths,
	// The quick billing audit hunts on its own model; the rest follow the org's.
	discoveryModel: profile === "quick" ? "openai/gpt-6-luna" : null,
	validationModel: null,
	createdBy: "user_maya",
	createdAt: Num.subtract(now, Num.multiply(20, DAY)),
	updatedAt: Num.subtract(now, Num.multiply(20, DAY)),
})

export const targetsOf = (now: number) =>
	Schema.decodeSync(SecurityAuditTargetsResponse)({
		targets: [
			target(TARGET_IDS.gateway, "acme/api-gateway", "main", "deep", [], now),
			target(TARGET_IDS.dashboard, "acme/web-dashboard", "main", "deep", [], now),
			target(
				TARGET_IDS.billing,
				"acme/billing-service",
				"release/2026-10",
				"quick",
				["services/billing/src"],
				now,
			),
			target(TARGET_IDS.terraform, "acme/infra-terraform", "main", "deep", ["modules"], now),
		],
	})

/** The four targets and the deep one, for the run page's target lookup. */
export const labTargetsOf = (now: number) =>
	Schema.decodeSync(SecurityAuditTargetsResponse)({
		targets: [
			...targetsOf(now).targets,
			target(DEEP_TARGET_ID, "acme/notes-service", "main", "deep", [], now),
		],
	})

type RunSeed = Readonly<{
	id: string
	targetId: string
	status: "in_progress" | "complete" | "incomplete" | "failed"
	profile: "deep" | "quick"
	scopePaths?: ReadonlyArray<string>
	sourceRef: string
	spent: number
	input: number
	output: number
	cost: number | null
	startedAt: number
	finishedAt: number | null
	incompleteReason?: string
	error?: string
}>

const run = (seed: RunSeed) => ({
	id: seed.id,
	targetId: seed.targetId,
	kind: "manual",
	status: seed.status,
	sourceRef: seed.sourceRef,
	profile: seed.profile,
	scopePaths: seed.scopePaths ?? [],
	budget: null,
	invocationsSpent: seed.spent,
	inputTokens: seed.input,
	outputTokens: seed.output,
	costUsd: seed.cost,
	// The default $0.02 sandbox fee per agent invocation.
	sandboxUsd: Num.divideUnsafe(Num.round(Num.multiply(seed.spent, 2), 0), 100),
	discoveryModel:
		seed.profile === "quick" ? "openai/gpt-6-luna" : "deepseek/deepseek-v4.1-flash-1214:nitro",
	validationModel: "anthropic/claude-sonnet-5.6",
	incompleteReason: seed.incompleteReason ?? null,
	error: seed.error ?? null,
	startedAt: seed.startedAt,
	finishedAt: seed.finishedAt,
})

const runSeeds = (now: number): ReadonlyArray<RunSeed> => [
	{
		id: RUN_IDS.dashboard,
		targetId: TARGET_IDS.dashboard,
		status: "in_progress",
		profile: "deep",
		sourceRef: "4e9a1c7f0d2b8e6a1c3f5d7b9e0a2c4f6b8d0e1a",
		spent: 186,
		input: 9_020_000,
		output: 391_000,
		cost: 97.15,
		startedAt: Num.subtract(now, Num.multiply(72, MINUTE)),
		finishedAt: null,
	},
	{
		id: RUN_IDS.gateway,
		targetId: TARGET_IDS.gateway,
		status: "complete",
		profile: "deep",
		sourceRef: "9f3c2a1b7e0d4c6a8b2e1f3d5c7a9b0e2d4f6a8c",
		spent: 352,
		input: 9_420_000,
		output: 380_000,
		cost: 412.8,
		startedAt: Num.subtract(Num.subtract(now, Num.multiply(2, HOUR)), Num.multiply(221, MINUTE)),
		finishedAt: Num.subtract(now, Num.multiply(2, HOUR)),
	},
	{
		id: RUN_IDS.billing,
		targetId: TARGET_IDS.billing,
		status: "incomplete",
		profile: "quick",
		scopePaths: ["services/billing/src"],
		sourceRef: "b71d3e0a5c2f4e6b8d0a1c3e5f7b9d1a3c5e7f9b",
		spent: 120,
		input: 5_610_000,
		output: 224_000,
		cost: 61.02,
		startedAt: Num.subtract(Num.subtract(now, DAY), Num.multiply(126, MINUTE)),
		finishedAt: Num.subtract(now, DAY),
		incompleteReason: "org_spend_limit_reached",
	},
	{
		id: RUN_IDS.billingCancelled,
		targetId: TARGET_IDS.billing,
		status: "incomplete",
		profile: "quick",
		scopePaths: ["services/billing/src"],
		sourceRef: "51be0c9f4a2c6e8b0d1f3a5c7e9b1d3f5a7c9e0b",
		spent: 31,
		input: 1_200_000,
		output: 52_000,
		cost: 14.6,
		startedAt: Num.subtract(now, Num.multiply(3, DAY)),
		finishedAt: Num.sum(Num.subtract(now, Num.multiply(3, DAY)), Num.multiply(40, MINUTE)),
		incompleteReason: "cancelled",
	},
	{
		id: RUN_IDS.terraform,
		targetId: TARGET_IDS.terraform,
		status: "failed",
		profile: "deep",
		scopePaths: ["modules"],
		sourceRef: "main",
		spent: 0,
		input: 0,
		output: 0,
		cost: 0,
		startedAt: Num.subtract(now, Num.multiply(4, DAY)),
		finishedAt: Num.sum(Num.subtract(now, Num.multiply(4, DAY)), MINUTE),
		error: "The audit could not start: the sandbox did not come up in time.",
	},
]

/** Deep runs on the notes service: one that stopped for several reasons, one mid wave 1. */
const deepRunSeeds = (now: number): ReadonlyArray<RunSeed> => [
	{
		id: DEEP_RUN_IDS.incomplete,
		targetId: DEEP_TARGET_ID,
		status: "incomplete",
		profile: "deep",
		sourceRef: "d33p0a71c2e4b6d8f0a1c3e5b7d9f1a3c5e7b9d1",
		spent: 214,
		input: 11_300_000,
		output: 402_000,
		cost: 38.4,
		startedAt: Num.subtract(now, Num.multiply(3, HOUR)),
		finishedAt: Num.sum(Num.subtract(now, Num.multiply(3, HOUR)), Num.multiply(70, MINUTE)),
		incompleteReason:
			"critic_unavailable: post-wave critic after wave 2; record_verification_incomplete; org_budget_unavailable",
	},
	{
		id: DEEP_RUN_IDS.live,
		targetId: DEEP_TARGET_ID,
		status: "in_progress",
		profile: "deep",
		sourceRef: "d33p1b84e0a2c4e6b8d0f2a4c6e8b0d2f4a6c8e0",
		spent: 41,
		input: 1_900_000,
		output: 71_000,
		cost: null,
		startedAt: Num.subtract(now, Num.multiply(24, MINUTE)),
		finishedAt: null,
	},
	{
		id: DEEP_RUN_IDS.checking,
		targetId: DEEP_TARGET_ID,
		status: "in_progress",
		profile: "deep",
		sourceRef: "d3392c95f1b3d5f7a9c1e3b5d7f9a1c3e5b7d9f1",
		spent: 143,
		input: 8_100_000,
		output: 311_000,
		cost: 27.6,
		startedAt: Num.subtract(now, Num.multiply(96, MINUTE)),
		finishedAt: null,
	},
	{
		id: DEEP_RUN_IDS.withinLimit,
		targetId: DEEP_TARGET_ID,
		status: "complete",
		profile: "deep",
		sourceRef: "d3393da6a2c4e6b8d0f2a4c6e8b0d2f4a6c8e0b2",
		spent: 96,
		input: 5_300_000,
		output: 204_000,
		cost: 17.9,
		startedAt: Num.subtract(now, Num.multiply(4, HOUR)),
		finishedAt: Num.sum(Num.subtract(now, Num.multiply(4, HOUR)), Num.multiply(52, MINUTE)),
	},
]

/** The org's settings: $1,184 of its $2,000 this month, on the default models. */
export const settingsOf = (now: number) => {
	const date = DateTime.toDateUtc(DateTime.makeUnsafe(now))
	return Schema.decodeSync(SecurityAuditSettings)({
		monthlySpendLimitUsd: 2_000,
		spentUsd: 1_184.32,
		since: Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1),
		resetsAt: Date.UTC(date.getUTCFullYear(), Num.increment(date.getUTCMonth()), 1),
		discoveryModel: "deepseek/deepseek-v4.1-flash-1214:nitro",
		validationModel: "anthropic/claude-sonnet-5.6",
	})
}

/** Per run, what its snapshot holds, as the API counts it for admins. */
const findingCountsOf = (now: number, runIds: ReadonlyArray<string>) =>
	Rec.fromEntries(
		Arr.map(runIds, (runId) => {
			const findings = runFindingsOf(now, runId).findings
			const severityOf = (finding: (typeof findings)[number]) =>
				finding.verdict === "confirmed"
					? (finding.overallSeverity ?? "informational")
					: finding.verdict === "needs_validation"
						? finding.estimatedSeverity
						: null
			const at = (severity: string) =>
				Arr.filter(findings, (finding) => severityOf(finding) === severity).length
			return [
				runId,
				{
					critical: at("critical"),
					high: at("high"),
					medium: at("medium"),
					low: at("low"),
					informational: at("informational"),
					unverified: Arr.filter(
						findings,
						(finding) =>
							finding.verdict === "needs_validation" && finding.estimatedSeverity !== null,
					).length,
					needsValidation: Arr.filter(
						findings,
						(finding) =>
							finding.verdict === "needs_validation" && finding.estimatedSeverity === null,
					).length,
					rejected: Arr.filter(findings, (finding) => finding.verdict === "rejected").length,
				},
			]
		}),
	)

export const runsOf = (now: number) => {
	const runs = Arr.map(runSeeds(now), run)
	return Schema.decodeUnknownSync(SecurityAuditRunsResponse)({
		runs,
		findingCounts: findingCountsOf(
			now,
			Arr.map(runs, (entry) => entry.id),
		),
	})
}

const UNIT_COUNTS = new Map<string, Readonly<Record<string, number>>>([
	[
		RUN_IDS.dashboard,
		{
			covered: 52,
			candidate: 9,
			in_progress: 14,
			planned: 61,
			blocked: 3,
			deferred: 6,
			not_applicable: 3,
		},
	],
	[RUN_IDS.gateway, { covered: 196, candidate: 12, not_applicable: 4 }],
	[RUN_IDS.billing, { covered: 33, candidate: 5, deferred: 12, blocked: 3, planned: 1 }],
	[RUN_IDS.billingCancelled, { covered: 10, planned: 30 }],
	[RUN_IDS.terraform, {}],
	[DEEP_RUN_IDS.incomplete, { covered: 31, not_applicable: 2, deferred: 20, planned: 8 }],
	[DEEP_RUN_IDS.live, { covered: 12, candidate: 2, in_progress: 4, planned: 14 }],
	[DEEP_RUN_IDS.checking, { covered: 43, candidate: 9, not_applicable: 2, deferred: 7 }],
	[DEEP_RUN_IDS.withinLimit, { covered: 37, candidate: 4, not_applicable: 2, deferred: 18 }],
])

const REPORTS = {
	report: "# Security audit report\n\nacme/billing-service at b71d3e0, quick profile, scope services/billing/src.\n\n## Summary\n\n3 confirmed findings, 1 needs validation, 1 rejected.\n\n## Coverage\n\n38 of 54 units closed. 16 units are gaps: 12 deferred when the org reached its monthly spend limit, 3 blocked on missing context, 1 planned and never assigned.\n",
	findingsDetail:
		"# Findings detail\n\n## Webhook replay accepted after signature window\n\nThe handler verifies the signature but never checks the timestamp against a window.\n",
	needsValidation:
		"# Needs validation\n\n## Proration job may run twice under retry\n\nNeeds a retry under load to observe.\n",
}

export const runDetailOf = (now: number, runId: string) => {
	const found = Arr.findFirst(
		[...runSeeds(now), ...deepRunSeeds(now)],
		(candidate) => candidate.id === runId,
	)
	if (Option.isNone(found)) throw new RangeError(`No fixture run ${runId}`)
	const seed = found.value
	const counts = UNIT_COUNTS.get(seed.id) ?? {}
	return Schema.decodeUnknownSync(SecurityAuditRunDetail)({
		...run(seed),
		reports: seed.finishedAt === null || seed.status === "failed" ? null : REPORTS,
		architectureMd: null,
		executionProfile:
			seed.status === "failed"
				? null
				: {
						mode: "source_only",
						ecosystems: ["node", "go"],
						privateDependencies: [".npmrc: private source npm.pkg.github.com"],
						reasons: [
							"no execution sandbox for Node.js, Go yet",
							"private dependencies detected, which cannot be installed without credentials (.npmrc: private source npm.pkg.github.com)",
						],
					},
		progress: progressOf(now, seed.id),
		...(seed.finishedAt === null
			? {
					activity: {
						reservedUsd: seed.id === RUN_IDS.dashboard ? 41.5 : 9.2,
						activeAgents: Arr.map(ACTIVE_AGENTS.get(seed.id) ?? [], ([agentId, role, ago]) => ({
							agentId,
							role,
							startedAt: Num.subtract(now, Num.multiply(ago, MINUTE)),
						})),
					},
				}
			: undefined),
		unitCounts: counts,
		unitTotal: Arr.reduce(Rec.values(counts), 0, (sum, count) => Num.sum(sum, count)),
	})
}

type EventSeed = Readonly<{
	ago: number
	kind: "Agent" | "Phase" | "Note"
	message?: string
	phase?: string
	detail?: string
	role?: string
	agentId?: string
	outcome?: string
	cost?: number
	/** A checking phase's claims or records, and how many are done (all of them, unless it says). */
	total?: number
	checked?: number
}>

const EVENTS: ReadonlyArray<EventSeed> = [
	{
		ago: 0.2,
		kind: "Agent",
		role: "hunter",
		agentId: "hunter-w2-7",
		outcome: "ok",
		message: "Share tokens are 128-bit and compared in constant time.",
		cost: 0.84,
	},
	{
		ago: 0.7,
		kind: "Agent",
		role: "hunter",
		agentId: "hunter-w2-5",
		outcome: "ok",
		message: "Avatar path is built from the upload filename without basename().",
		cost: 1.12,
	},
	{
		ago: 3.3,
		kind: "Phase",
		phase: "wave-2",
		detail: "23 hunters over 23 units",
	},
	{
		ago: 3.4,
		kind: "Agent",
		role: "critic",
		agentId: "critic-w1-post",
		outcome: "ok",
		message: "Added 11 units, including graphql resolvers and admin impersonation.",
		cost: 0.61,
	},
	{
		ago: 12,
		kind: "Agent",
		role: "hunter",
		agentId: "hunter-w1-18",
		outcome: "ok",
		message: "SameSite policy is set by deploy config that is not in the repository.",
		cost: 0.47,
	},
	{
		ago: 38,
		kind: "Phase",
		phase: "wave-1",
		detail: "137 hunters over 137 units",
	},
	{
		ago: 51,
		kind: "Note",
		message: "Code execution is unavailable. Candidates that need it stay needs validation.",
	},
	{
		ago: 53,
		kind: "Phase",
		phase: "ledger-seeded",
		detail: "137 units, 137 planned",
	},
	{
		ago: 60,
		kind: "Phase",
		phase: "reconnaissance",
		detail: "No prior ledger exists.",
	},
]

/** The engine writes a phase's detail and, for a checking one, how much it has to check. */
const phase = (ago: number, name: string, detail: string, total?: number): EventSeed => ({
	ago,
	kind: "Phase",
	phase: name,
	detail,
	...Option.match(Option.fromUndefinedOr(total), {
		onNone: () => undefined,
		onSome: (total) => ({ total }),
	}),
})

const RECON: ReadonlyArray<EventSeed> = [
	phase(53, "ledger-seeded", "137 units, 137 planned"),
	phase(60, "reconnaissance", "No prior ledger exists."),
]

/** Minutes into the deep incomplete run (started 180 minutes ago) as minutes ago. */
const intoDeepRun = (minute: number) => Num.subtract(180, minute)

/** The deep run's log, newest first: three stop reasons, failed and discarded agents. */
const DEEP_INCOMPLETE_LOG: ReadonlyArray<EventSeed> = [
	phase(intoDeepRun(70), "finished", "incomplete, 214 agents run"),
	{ ago: intoDeepRun(69), kind: "Note", message: "incomplete: org_budget_unavailable" },
	{
		ago: intoDeepRun(68),
		kind: "Note",
		message: "record-3-1 not run: the organization's audit spend could not be read",
	},
	{ ago: intoDeepRun(66.5), kind: "Note", message: "incomplete: record_verification_incomplete" },
	{
		ago: intoDeepRun(66),
		kind: "Agent",
		role: "record-verifier",
		agentId: "record-2-1",
		outcome: "failed",
		message: "the sandbox stopped answering",
	},
	phase(intoDeepRun(60), "record-verification", "8 records", 8),
	{
		ago: intoDeepRun(59),
		kind: "Agent",
		role: "candidate-verifier",
		agentId: "verify-4",
		outcome: "ok",
		message: "Kept as needs validation: the retry path has to run to show it.",
		cost: 0.42,
	},
	phase(intoDeepRun(50), "candidate-validation", "10 claims to check", 10),
	{
		ago: intoDeepRun(45),
		kind: "Note",
		message: "incomplete: critic_unavailable: post-wave critic after wave 2",
	},
	{
		ago: intoDeepRun(44),
		kind: "Agent",
		role: "critic",
		agentId: "critic-w2-post",
		outcome: "discarded",
		message: "result broke its contract at: missing_units[3].surface",
		cost: 0.31,
	},
	{
		ago: intoDeepRun(40),
		kind: "Agent",
		role: "hunter",
		agentId: "hunter-w2-6",
		outcome: "ok",
		message: "Attachment names are passed to the storage key without normalising.",
		cost: 0.58,
	},
	{
		ago: intoDeepRun(38),
		kind: "Agent",
		role: "hunter",
		agentId: "hunter-w2-2",
		outcome: "failed",
		message: "the agent did not answer within its time limit",
	},
	phase(intoDeepRun(25), "wave-2", "21 hunters over 21 units"),
	phase(intoDeepRun(10), "wave-1", "32 hunters over 32 units"),
	phase(intoDeepRun(8), "ledger-seeded", "32 units, 32 planned"),
	phase(intoDeepRun(0), "reconnaissance", "No prior ledger exists."),
]

/** Each run's own log, newest first: what its engine would have written. */
const EVENTS_BY_RUN = new Map<string, ReadonlyArray<EventSeed>>([
	[RUN_IDS.dashboard, EVENTS],
	[
		RUN_IDS.gateway,
		[
			phase(1, "finished", "complete, 352 agents run"),
			phase(9, "record-verification", "12 records", 12),
			phase(30, "candidate-validation", "14 claims to check", 14),
			phase(44, "wave-1", "196 hunters over 196 units"),
			...RECON,
		],
	],
	[
		RUN_IDS.billing,
		[
			phase(-1, "finished", "incomplete, 120 agents run"),
			phase(-0.5, "candidate-validation", "5 claims to check", 5),
			...EVENTS,
		],
	],
	[
		RUN_IDS.billingCancelled,
		[
			{ ago: 2, kind: "Note", message: "Cancelled by an admin. The units in flight were released." },
			phase(38, "wave-1", "10 hunters over 10 units"),
			...RECON,
		],
	],
	[RUN_IDS.terraform, []],
	[DEEP_RUN_IDS.incomplete, DEEP_INCOMPLETE_LOG],
	[
		DEEP_RUN_IDS.checking,
		[
			{
				ago: 0.7,
				kind: "Agent",
				role: "candidate-verifier",
				agentId: "verify-7",
				outcome: "ok",
				message: "Rejected: the storage key is rebuilt from the attachment id.",
				cost: 0.38,
			},
			{ ...phase(9, "candidate-validation", "12 claims to check", 12), checked: 6 },
			{ ago: 9.4, kind: "Note", message: "budget_cannot_reserve_critics_and_validation" },
			phase(41, "wave-2", "19 hunters over 19 units"),
			phase(52, "validation-w1", "5 claims to check", 5),
			phase(81, "wave-1", "42 hunters over 42 units"),
			phase(86, "ledger-seeded", "42 units, 42 planned"),
			phase(94, "reconnaissance", "No prior ledger exists."),
		],
	],
	[
		DEEP_RUN_IDS.withinLimit,
		[
			phase(188, "finished", "complete, 96 agents run"),
			phase(194, "record-verification", "5 records", 5),
			phase(196, "candidate-validation", "0 claims to check", 0),
			phase(209, "validation-w1", "7 claims to check", 7),
			{ ago: 210, kind: "Note", message: "budget_cannot_reserve_critics_and_validation" },
			phase(231, "wave-1", "43 hunters over 43 units"),
			phase(234, "ledger-seeded", "61 units, 61 planned"),
			phase(239, "reconnaissance", "No prior ledger exists."),
		],
	],
	[
		DEEP_RUN_IDS.live,
		[
			{
				ago: 0.4,
				kind: "Agent",
				role: "hunter",
				agentId: "hunter-w1-9",
				outcome: "ok",
				message: "Share links are scoped to the note owner's workspace.",
				cost: 0.36,
			},
			{
				ago: 1.6,
				kind: "Agent",
				role: "hunter",
				agentId: "hunter-w1-7",
				outcome: "discarded",
				message: "empty answer",
			},
			{
				ago: 3,
				kind: "Agent",
				role: "hunter",
				agentId: "hunter-w1-4",
				outcome: "ok",
				message: "Comment markdown is rendered with raw HTML allowed.",
				cost: 0.51,
			},
			phase(14, "wave-1", "32 hunters over 32 units"),
			phase(18, "ledger-seeded", "32 units, 32 planned"),
			phase(24, "reconnaissance", "No prior ledger exists."),
		],
	],
])

/** Agents at work on each live run, oldest first: id, role and minutes since launch. */
const ACTIVE_AGENTS = new Map<string, ReadonlyArray<readonly [string, string, number]>>([
	[
		RUN_IDS.dashboard,
		[
			["hunter-w2-11", "hunter", 6.4],
			["hunter-w2-12", "hunter", 4.1],
		],
	],
	[
		DEEP_RUN_IDS.live,
		[
			["hunter-w1-11", "hunter", 3.2],
			["hunter-w1-12", "hunter", 1.1],
		],
	],
	[
		DEEP_RUN_IDS.checking,
		[
			["verify-6", "candidate-verifier", 7.5],
			["verify-8-r1", "candidate-verifier", 2.2],
			["verify-9", "candidate-verifier", 0.6],
		],
	],
])

/** The phases of a run's log, oldest first, as the API counts them. */
const progressOf = (now: number, runId: string) => {
	const log = EVENTS_BY_RUN.get(runId) ?? []
	const atOf = (event: EventSeed) => Num.subtract(now, Num.multiply(event.ago, MINUTE))
	const newest = log[0]
	return {
		phases: Arr.flatMap(Arr.reverse(log), (event) =>
			event.phase === undefined
				? []
				: [
						{
							phase: event.phase,
							detail: event.detail ?? null,
							at: atOf(event),
							checked: event.checked ?? event.total ?? null,
							total: event.total ?? null,
						},
					],
		),
		lastEventAt: newest === undefined ? null : atOf(newest),
	}
}

export const eventsOf = (now: number, runId: string) =>
	Schema.decodeSync(SecurityAuditEventsResponse)({
		events: Arr.map(EVENTS_BY_RUN.get(runId) ?? [], (event, index) => ({
			id: `${runId}_evt_${index}`,
			at: Num.subtract(now, Num.multiply(event.ago, MINUTE)),
			kind: event.kind,
			role: event.role ?? null,
			agentId: event.agentId ?? null,
			outcome: event.outcome ?? null,
			message: event.message ?? null,
			phase: event.phase ?? null,
			detail: event.detail ?? null,
			costUsd: event.cost ?? null,
			inputTokens: null,
			outputTokens: null,
		})),
	})

const unit = (
	coverageId: string,
	status: string,
	wave: number,
	subsystem: string | null,
	attackClass: string | null,
	surface: string | null,
	boundary: string | null,
	extra: Readonly<{
		agentId?: string
		results?: ReadonlyArray<string>
		unresolved?: ReadonlyArray<string>
		stale?: boolean
	}> = {},
) => ({
	coverageId,
	status,
	wave,
	agentId: extra.agentId ?? null,
	stale: extra.stale ?? false,
	subsystem,
	surface,
	boundary,
	attackClass,
	priorStatus: null,
	priority: null,
	failedAttempts: null,
	resultFingerprints: extra.results ?? [],
	carriedFingerprint: null,
	unresolved: extra.unresolved ?? [],
})

/** A deep ledger as the engine writes it: skill anchors for attack classes, `file#entry` surfaces. */
const deepUnits = (live: boolean, leftOut = "Not reached: no more units were planned after wave 2") => [
	unit(
		"u-share-token",
		"covered",
		1,
		"share links",
		"ATTACK-CLASSES.md#Broken-Access-Control",
		"src/share/routes.ts#GET /share/:token",
		"anonymous",
	),
	unit(
		"u-comment-render",
		"candidate",
		1,
		"comments",
		"ATTACK-CLASSES.md#Injection",
		"src/comments/render.ts#renderMarkdown",
		"other users",
		{ results: ["fp-comment-html"] },
	),
	unit(
		"u-attachments-key",
		live ? "in_progress" : "candidate",
		live ? 1 : 2,
		"attachments",
		"ATTACK-CLASSES.md#Path-Traversal",
		"src/attachments/upload.ts#POST /attachments",
		"object storage",
		live ? { agentId: "hunter-w1-11" } : { results: ["fp-attachment-key"] },
	),
	unit(
		"u-export-job",
		live ? "in_progress" : "covered",
		1,
		"exports",
		"ATTACK-CLASSES.md#Broken-Access-Control",
		"src/export/job.ts#runExport",
		"workspace boundary",
		live ? { agentId: "hunter-w1-12" } : {},
	),
	unit(
		"u-invite-accept",
		live ? "planned" : "deferred",
		live ? 1 : 0,
		"invitations",
		"COMPANION.md#Token-Reuse",
		"src/invites/accept.ts#POST /invites/:id/accept",
		"workspace boundary",
		live ? {} : { unresolved: [leftOut] },
	),
	unit(
		"u-search-filter",
		live ? "planned" : "deferred",
		live ? 1 : 0,
		"search",
		"ATTACK-CLASSES.md#Injection",
		"src/search/query.ts#buildFilter",
		"workspace boundary",
		live ? {} : { unresolved: [leftOut] },
	),
	unit(
		"u-webhook-out",
		"planned",
		live ? 1 : 3,
		"outbound webhooks",
		"ATTACK-CLASSES.md#Server-Side-Request-Forgery",
		"src/hooks/deliver.ts#deliver",
		"internal network",
	),
]

export const unitsOf = (runId?: string) =>
	Schema.decodeUnknownSync(SecurityAuditUnitsResponse)({
		units: Arr.some(Rec.values(DEEP_RUN_IDS), (id) => id === runId)
			? deepUnits(
					runId === DEEP_RUN_IDS.live,
					runId === DEEP_RUN_IDS.incomplete
						? undefined
						: "budget_cannot_reserve_critics_and_validation",
				)
			: [
					unit(
						"u-exports-bola",
						"covered",
						1,
						"exports",
						"broken object authorization",
						"POST /v1/exports",
						"tenant boundary",
					),
					unit(
						"u-auth-redirect",
						"candidate",
						1,
						"auth callback",
						"open redirect",
						"GET /auth/callback",
						"user session",
						{ results: ["fp-open-redirect"] },
					),
					unit(
						"u-webhooks-sig",
						"covered",
						1,
						"webhooks",
						"signature bypass",
						"POST /webhooks/stripe",
						"external caller",
					),
					unit(
						"u-share-token",
						"in_progress",
						2,
						"share links",
						"token guessing",
						"GET /share/:token",
						"anonymous",
						{ agentId: "hunter-w2-11" },
					),
					unit(
						"u-avatar-path",
						"in_progress",
						2,
						"avatar upload",
						"path traversal",
						"POST /api/avatars",
						"file storage",
						{ agentId: "hunter-w2-12" },
					),
					unit(
						"u-graphql-authz",
						"planned",
						2,
						"graphql resolvers",
						"authorization bypass",
						"/graphql",
						"tenant boundary",
					),
					unit(
						"u-session-fixation",
						"blocked",
						1,
						"session cookies",
						"fixation",
						"middleware/session.ts",
						"browser",
						{ unresolved: ["needs deploy config"] },
					),
					unit(
						"u-refunds-race",
						"deferred",
						0,
						"refunds",
						"race condition on double submit",
						"POST /refunds",
						"payment provider",
						{ unresolved: ["Not reached before the spend limit"] },
					),
					unit(
						"u-invoice-pdf",
						"deferred",
						0,
						"invoice pdf",
						"path traversal",
						"GET /invoices/:id/pdf",
						"file storage",
						{ unresolved: ["Not reached before the spend limit"] },
					),
					unit("u-legacy-7f2a91", "planned", 0, null, null, null, null, { stale: true }),
					unit(
						"u-markdown-xss",
						"not_applicable",
						1,
						"markdown render",
						"stored XSS",
						"app/notes/render.tsx",
						"other users",
					),
				],
	})

type FindingSeed = Readonly<{
	fingerprint: string
	targetId: string
	verdict: "confirmed" | "needs_validation" | "rejected"
	severity: "critical" | "high" | "medium" | "low" | null
	status?: "open" | "fixed" | "dismissed" | "accepted_risk"
	title: string
	file: string
	line: number
	runId: string
	/** The earlier run that first reported it, when not `runId`. */
	firstRunId?: string
	/** A lead's severity as the engine estimated it; leads from older runs carry none. */
	estimate?: "critical" | "high" | "medium" | "low" | null
	ago: number
	createdAgo?: number
}>

const record = (seed: FindingSeed) => {
	const common = {
		fingerprint: seed.fingerprint,
		title: seed.title,
		description:
			"POST /v1/exports reads tenantId from the JSON body and passes it to the export query. The session's tenant is never compared with it, so any signed-in user can export another tenant's data by changing one field.",
		trace: [
			{
				kind: "entrypoint",
				file: seed.file,
				line: seed.line,
				scope: "createExport",
				description:
					"Any authenticated session reaches the handler. The body is parsed without a tenant check.",
			},
			{
				kind: "sink",
				file: "src/exports/query.ts",
				line: 31,
				scope: "selectRows",
				description:
					"The id goes straight into the WHERE clause. No other filter limits the rows to the caller.",
			},
		],
		evidence: [{ file: seed.file, line: seed.line, description: "tenantId is read from the body." }],
	}
	if (seed.verdict === "confirmed")
		return {
			...common,
			verdict: "confirmed",
			root_cause:
				"The handler trusts a client-supplied tenant id instead of the one bound to the session.",
			intended_behavior:
				"Exports are scoped to the caller's tenant. Every other route reads it from ctx.session.tenantId.",
			conditions: [
				{ kind: "authentication_level", description: "any signed-in user" },
				{ kind: "data_state", description: "target tenant id known" },
			],
			execution: {
				attacker_perspective:
					"A user with any account in a different tenant, using only the public API and their own session cookie.",
				payloads: ['POST /v1/exports\n{ "tenantId": "tn_8f21c0", "range": "last_90_days" }'],
				instructions: [
					"Sign in to your own tenant and copy the session cookie.",
					"Send the request above with another tenant's id. Ids appear in shared dashboard links.",
					"Download the finished export from GET /v1/exports/:jobId.",
				],
				observed_result:
					"Shown from source only: the query returns the other tenant's rows. Not executed, since audits cannot run code yet.",
			},
			remediation: {
				strategy:
					"Drop tenantId from the request schema and take it from the session, as the other export routes do.",
				code_changes: [
					{
						file_name: seed.file,
						fixed_code:
							"const job = await exports.start({ tenantId: ctx.session.tenantId, range: body.range })",
					},
				],
			},
			severity: {
				likelihood: {
					score: "high",
					reason: "Needs only a normal account and a tenant id, which appears in shared links.",
				},
				impact: {
					score: seed.severity ?? "low",
					reason: "Full read of another tenant's event history, including user emails.",
				},
				overall_severity: seed.severity ?? "low",
			},
			confidence: { score: "high", reason: "Every cited line was re-read and the trace reproduced." },
		}
	if (seed.verdict === "needs_validation")
		return {
			...common,
			verdict: "needs_validation",
			claimed_root_cause: "The job is not idempotent and the queue retries on timeout.",
			blockers: ["needs a retry under load to observe"],
			validation_plan: { local: "Run the job twice against one invoice and compare the ledger rows." },
		}
	return {
		...common,
		verdict: "rejected",
		claimed_root_cause: "The admin export route skips the role check.",
		reason: "The route is mounted behind requireAdmin in the router; the hunter read the handler alone.",
	}
}

const FINDINGS: ReadonlyArray<FindingSeed> = [
	{
		fingerprint: "exports-tenant-body-8b9e",
		targetId: TARGET_IDS.gateway,
		verdict: "confirmed",
		severity: "critical",
		title: "Tenant id taken from request body in /v1/exports",
		file: "src/routes/exports.ts",
		line: 88,
		runId: RUN_IDS.gateway,
		ago: Num.multiply(2, HOUR),
	},
	{
		fingerprint: "webhook-timing-1d4c",
		targetId: TARGET_IDS.gateway,
		verdict: "confirmed",
		severity: "high",
		title: "Webhook signature compared with non-constant-time equality",
		file: "src/webhooks/verify.ts",
		line: 41,
		runId: RUN_IDS.gateway,
		ago: Num.multiply(2, HOUR),
	},
	{
		fingerprint: "open-redirect-2b7f",
		targetId: TARGET_IDS.dashboard,
		verdict: "confirmed",
		severity: "high",
		title: "Open redirect through returnTo on sign-in callback",
		file: "app/auth/callback.ts",
		line: 23,
		runId: RUN_IDS.dashboard,
		ago: Num.multiply(18, MINUTE),
		createdAgo: Num.multiply(18, MINUTE),
	},
	{
		fingerprint: "refund-owner-c0d4",
		targetId: TARGET_IDS.billing,
		verdict: "confirmed",
		severity: "critical",
		title: "Refund endpoint skips the invoice ownership check",
		file: "src/refunds/create.ts",
		line: 29,
		runId: RUN_IDS.billing,
		firstRunId: RUN_IDS.billingCancelled,
		ago: DAY,
		createdAgo: Num.multiply(3, DAY),
	},
	{
		fingerprint: "webhook-replay-77aa",
		targetId: TARGET_IDS.billing,
		verdict: "confirmed",
		severity: "high",
		title: "Webhook replay accepted after signature window",
		file: "src/webhooks/handler.ts",
		line: 57,
		runId: RUN_IDS.billing,
		ago: DAY,
	},
	{
		fingerprint: "currency-precision-91c0",
		targetId: TARGET_IDS.billing,
		verdict: "confirmed",
		severity: "medium",
		title: "Invoice totals trust client-sent currency precision",
		file: "src/invoices/create.ts",
		line: 131,
		runId: RUN_IDS.billing,
		ago: DAY,
	},
	{
		fingerprint: "session-token-log-04de",
		targetId: TARGET_IDS.gateway,
		verdict: "confirmed",
		severity: "medium",
		title: "Session token logged at debug level on refresh",
		file: "src/auth/refresh.ts",
		line: 72,
		runId: RUN_IDS.gateway,
		ago: Num.multiply(2, HOUR),
	},
	{
		fingerprint: "stripe-email-meta-5e21",
		targetId: TARGET_IDS.billing,
		verdict: "confirmed",
		severity: "low",
		title: "Customer email echoed into Stripe metadata unescaped",
		file: "src/stripe/customer.ts",
		line: 44,
		runId: RUN_IDS.billing,
		ago: DAY,
	},
	{
		fingerprint: "ratelimit-xff-3a19",
		targetId: TARGET_IDS.gateway,
		verdict: "confirmed",
		severity: "high",
		status: "dismissed",
		title: "Rate limit keyed on X-Forwarded-For set by the client",
		file: "src/middleware/limit.ts",
		line: 19,
		runId: RUN_IDS.gateway,
		ago: Num.multiply(2, HOUR),
	},
	{
		fingerprint: "cors-wildcard-6b02",
		targetId: TARGET_IDS.gateway,
		verdict: "confirmed",
		severity: "low",
		status: "fixed",
		title: "CORS allows any origin with credentials on /v1/health",
		file: "src/app.ts",
		line: 12,
		runId: RUN_IDS.gateway,
		ago: Num.multiply(3, DAY),
	},
	{
		fingerprint: "proration-twice-c4b1",
		estimate: "medium",
		targetId: TARGET_IDS.billing,
		verdict: "needs_validation",
		severity: null,
		title: "Proration job may run twice under retry",
		file: "src/jobs/proration.ts",
		line: 22,
		runId: RUN_IDS.billing,
		ago: DAY,
	},
	{
		fingerprint: "ssrf-image-proxy-0e88",
		estimate: "high",
		targetId: TARGET_IDS.gateway,
		verdict: "needs_validation",
		severity: null,
		title: "SSRF through image proxy redirect following",
		file: "src/proxy/image.ts",
		line: 64,
		runId: RUN_IDS.gateway,
		ago: Num.multiply(2, HOUR),
	},
	{
		fingerprint: "admin-export-role-ff10",
		targetId: TARGET_IDS.billing,
		verdict: "rejected",
		severity: null,
		title: "Admin export reachable without role check",
		file: "src/admin/export.ts",
		line: 15,
		runId: RUN_IDS.billing,
		ago: DAY,
	},
]

/** A lead from the deep run, scored as the engine estimated it, or unscored as an older run's. */
const deepLead = (
	fingerprint: string,
	title: string,
	file: string,
	line: number,
	verdict: "needs_validation" | "rejected" = "needs_validation",
	estimate: "critical" | "high" | "medium" | "low" | null = null,
): FindingSeed => ({
	fingerprint,
	targetId: DEEP_TARGET_ID,
	verdict,
	severity: null,
	estimate,
	title,
	file,
	line,
	runId: DEEP_RUN_IDS.incomplete,
	ago: Num.multiply(110, MINUTE),
})

/** Six leads to validate and two disproved, all from the deep run that stopped early. */
const DEEP_FINDINGS: ReadonlyArray<FindingSeed> = [
	deepLead(
		"comment-html-a1f0",
		"Comment markdown renders raw HTML for other members",
		"src/comments/render.ts",
		41,
		"needs_validation",
		"high",
	),
	deepLead(
		"attachment-key-b2e1",
		"Attachment name reaches the storage key unnormalised",
		"src/attachments/upload.ts",
		77,
		"needs_validation",
		"medium",
	),
	deepLead(
		"export-retry-c3d2",
		"Export job may write another workspace's rows on retry",
		"src/export/job.ts",
		118,
		"needs_validation",
		"critical",
	),
	deepLead(
		"invite-reuse-d4c3",
		"Invite token may be accepted twice under a race",
		"src/invites/accept.ts",
		33,
		"needs_validation",
		"medium",
	),
	deepLead(
		"share-expiry-e5b4",
		"Expired share links may stay readable from cache",
		"src/share/cache.ts",
		59,
	),
	deepLead(
		"hook-redirect-f6a5",
		"Outbound webhook may follow redirects to internal hosts",
		"src/hooks/deliver.ts",
		92,
		"needs_validation",
		"high",
	),
	deepLead(
		"search-filter-07b6",
		"Search filter concatenates the workspace id",
		"src/search/query.ts",
		24,
		"rejected",
	),
	deepLead("share-enum-18c7", "Share tokens can be enumerated", "src/share/routes.ts", 12, "rejected"),
]

const findingOf = (seed: FindingSeed, now: number) => ({
	fingerprint: seed.fingerprint,
	targetId: seed.targetId,
	verdict: seed.verdict,
	overallSeverity: seed.severity,
	estimatedSeverity: seed.verdict === "needs_validation" ? (seed.estimate ?? null) : null,
	status: seed.status ?? "open",
	statusReason:
		seed.status === "dismissed"
			? "The edge proxy overwrites X-Forwarded-For before the request reaches us."
			: null,
	statusChangedBy: seed.status === "dismissed" ? "user_maya" : null,
	statusChangedAt: seed.status === "dismissed" ? Num.subtract(now, HOUR) : null,
	record: record(seed),
	firstSeenRunId: seed.firstRunId ?? seed.runId,
	lastSeenRunId: seed.runId,
	firstSeenRef: "9f3c2a1",
	lastSeenRef: "9f3c2a1b7e0d4c6a8b2e1f3d5c7a9b0e2d4f6a8c",
	fixedRunId: seed.status === "fixed" ? RUN_IDS.gateway : null,
	createdAt: Num.subtract(now, seed.createdAgo ?? Num.multiply(5, DAY)),
	updatedAt: Num.subtract(now, seed.ago),
})

export const findingsOf = (now: number, targetId: string) =>
	Schema.decodeUnknownSync(SecurityAuditFindingsResponse)({
		findings: Arr.map(
			Arr.filter([...FINDINGS, ...DEEP_FINDINGS], (seed) => seed.targetId === targetId),
			(seed) => findingOf(seed, now),
		),
	})

/** What one run reported: every seed it saw, the earlier run included for carried findings. */
export const runFindingsOf = (now: number, runId: string) =>
	Schema.decodeUnknownSync(SecurityAuditFindingsResponse)({
		findings: Arr.map(
			Arr.filter(
				[...FINDINGS, ...DEEP_FINDINGS],
				(seed) => seed.runId === runId || seed.firstRunId === runId,
			),
			(seed) => findingOf(seed, now),
		),
	})

export const githubStatusOf = (connected = true) =>
	Schema.decodeUnknownSync(GithubIntegrationStatus)({
		connected,
		state: connected ? "connected" : "not_connected",
		accountLogin: connected ? "acme" : null,
		accountType: connected ? "organization" : null,
		repositorySelection: connected ? "selected" : null,
		ciTracesEnabled: true,
		auditLogEnabled: true,
		repositoryDiscovery: null,
		repositories: connected
			? Arr.map(["payments-api", "api-gateway", "web-dashboard", "billing-service"], (name, index) => ({
					id: `00000c01-0000-4000-8000-00000000000${Num.increment(index)}`,
					fullName: `acme/${name}`,
					htmlUrl: `https://github.com/acme/${name}`,
					isPrivate: true,
					status: "active",
					syncStatus: "ready",
					lastSyncedAt: null,
					lastSyncError: null,
					trackedBranch: "main",
					branches: [{ name: "main", isDefault: true }],
					prReviewEnabled: false,
					pullRequestsOpened7d: 0,
				}))
			: [],
	})
