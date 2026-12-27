/** A move from Sentry, Datadog and PostHog as the API answers it at every next step, for tests and the lab. */
import {
	isoTimestamp,
	type V2Migration,
	type V2MigrationActivity,
	type V2MigrationDay,
	type V2MigrationHistory,
	type V2MigrationItem,
	type V2MigrationItemCount,
	type V2MigrationNextStep,
	type V2MigrationPullRequest,
	type V2MigrationService,
	type V2MigrationSummary,
	type V2MigrationTool,
} from "@maple/domain/http/v2"
import {
	DEFAULT_MIGRATION_HISTORY_DAYS,
	keptHistoryDays,
	MIGRATION_DAY_MS,
	type MigrationCheckPart,
	type MigrationHistorySignal,
	type MigrationStep,
} from "@maple/domain/migration/model"
import type { MigrationNextStepCode, MigrationTurn } from "@maple/domain/migration/next-step"
import { migrationUsageOf } from "@maple/domain/migration/usage"
import { DEFAULT_RETENTION_DAYS } from "@maple/domain/retention"
import { MigrationId } from "@maple/primitives"
import { Array as Arr, DateTime, Number as Num, String as Str } from "effect"
import { presentKinds } from "./derive"

export const MIGRATION_ID = MigrationId.make("0199b1c4-0000-7000-8000-000000000001")
const FIRST_ID = MigrationId.make("0199b1c4-0000-7000-8000-000000000002")

export const MIGRATION_NOW = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-23T14:20:00Z"))

const minutesAgo = (minutes: number) =>
	isoTimestamp(Num.subtract(MIGRATION_NOW, Num.multiply(minutes, 60_000)))
const daysAgo = (days: number) => Num.subtract(MIGRATION_NOW, Num.multiply(days, MIGRATION_DAY_MS))
const dayAt = (ms: number): string => Str.takeLeft(10)(DateTime.formatIso(DateTime.makeUnsafe(ms)))

const DAY = 1440

const SENTRY: V2MigrationTool = {
	object: "migration_tool",
	id: "sentry",
	name: "Sentry",
	state: "read",
	adapter: "ready",
	signals: [
		{ signal: "traces", days: 90, records: 42_000_000, bytes: 63_000_000_000, unavailable: null },
		{ signal: "issues", days: 90, records: 1284, bytes: null, unavailable: null },
	],
	note: null,
	access_url: "https://sentry.io/settings/account/api/auth-tokens/",
}

const DATADOG: V2MigrationTool = {
	object: "migration_tool",
	id: "datadog",
	name: "Datadog",
	state: "read",
	adapter: "ready",
	signals: [
		{ signal: "logs", days: 30, records: 512_000_000, bytes: 410_000_000_000, unavailable: null },
		{ signal: "metrics", days: 455, records: 96_000_000, bytes: 11_500_000_000, unavailable: null },
	],
	note: null,
	access_url: "https://app.datadoghq.com/organization-settings/api-keys",
}

const POSTHOG: V2MigrationTool = {
	object: "migration_tool",
	id: "posthog",
	name: "PostHog",
	state: "read",
	adapter: "ready",
	signals: [{ signal: "events", days: 365, records: 21_000_000, bytes: null, unavailable: null }],
	note: null,
	access_url: "https://us.posthog.com/settings/user-api-keys",
}

/** A tool without an adapter of ours: the agent writes one. */
const SCOUT: V2MigrationTool = {
	object: "migration_tool",
	id: "scout-apm",
	name: "Scout APM",
	state: "reading",
	adapter: "written",
	signals: [
		{ signal: "issues", days: 90, records: 212, bytes: null, unavailable: null },
		{
			signal: "logs",
			days: null,
			records: null,
			bytes: null,
			unavailable: "Its API gives out single events only, no bulk export.",
		},
	],
	note: null,
	access_url: null,
}

const TOOLS = [SENTRY, DATADOG, POSTHOG]

const service = (
	name: string,
	runtime: string,
	repository: string,
	setupPath: string,
	tools: ReadonlyArray<string>,
	liveMinutesAgo: number | null,
): V2MigrationService => ({
	object: "migration_service",
	name,
	runtime,
	setup_path: setupPath,
	repository,
	tools,
	skipped: false,
	live_since: liveMinutesAgo === null ? null : minutesAgo(liveMinutesAgo),
})

/** The services, live since the minutes given in the same order. */
const servicesLive = (
	api: number | null,
	web: number | null,
	worker: number | null,
	billing: number | null,
): ReadonlyArray<V2MigrationService> => [
	service("checkout-api", "Node.js", "acme/api", "src/instrument.ts", ["sentry", "datadog"], api),
	service("web", "Next.js", "acme/web", "instrumentation.ts", ["sentry", "posthog"], web),
	service("email-worker", "Python", "acme/api", "services/email/otel.py", ["datadog"], worker),
	service("billing", "Go", "acme/billing", "cmd/billing/main.go", ["datadog"], billing),
]

const NOT_LIVE = servicesLive(null, null, null, null)
const ALL_LIVE = servicesLive(95, 92, 88, 61)

type HistoryOptions = Readonly<{
	tool: V2MigrationTool
	signal: MigrationHistorySignal
	/** Days sent and the share of the records imported. */
	uploadedDays: number
	imported: number
}>

const historyRow = ({ tool, signal, uploadedDays: sent, imported }: HistoryOptions): V2MigrationHistory => {
	const held = Arr.findFirst(tool.signals, (entry) => entry.signal === signal)
	const all = held._tag === "Some" ? held.value : { days: null, records: null, bytes: null }
	const selected = DEFAULT_MIGRATION_HISTORY_DAYS[signal]
	const kept_days = keptHistoryDays(signal, DEFAULT_RETENTION_DAYS)
	const days = Num.min(Num.min(selected, kept_days), all.days ?? selected)
	const uploadedDays = Num.min(sent, days)
	const part = Num.divideUnsafe(days, all.days ?? days)
	const records = Num.round(Num.multiply(all.records ?? 0, part), 0)
	const bytes = all.bytes === null ? null : Num.round(Num.multiply(all.bytes, part), 0)
	const usage = migrationUsageOf(signal, { records, bytes: bytes ?? 0 }, DEFAULT_RETENTION_DAYS)
	return {
		object: "migration_history",
		tool: tool.id,
		signal,
		available_days: all.days,
		available_records: all.records,
		kept_days,
		selected_days: selected,
		from_day: dayAt(daysAgo(days)),
		to_day: dayAt(MIGRATION_NOW),
		settled: uploadedDays === days,
		days,
		uploaded_days: uploadedDays,
		records,
		bytes,
		uploaded_records: Num.round(Num.multiply(records, Num.divideUnsafe(uploadedDays, days)), 0),
		imported_records: Num.round(Num.multiply(records, imported), 0),
		cut_records: 0,
		refused_records: 0,
		usage_usd: Num.sum(usage.ingestUsd, usage.storageUsd),
		unavailable: null,
	}
}

const historyAt = (
	logs: readonly [number, number],
	traces: readonly [number, number],
	metrics: readonly [number, number],
	events: readonly [number, number],
): ReadonlyArray<V2MigrationHistory> => [
	historyRow({ tool: DATADOG, signal: "logs", uploadedDays: logs[0], imported: logs[1] }),
	historyRow({ tool: SENTRY, signal: "traces", uploadedDays: traces[0], imported: traces[1] }),
	historyRow({ tool: DATADOG, signal: "metrics", uploadedDays: metrics[0], imported: metrics[1] }),
	historyRow({ tool: POSTHOG, signal: "events", uploadedDays: events[0], imported: events[1] }),
]

const PLANNED = historyAt([0, 0], [0, 0], [0, 0], [0, 0])
const HALF_IMPORTED = historyAt([18, 0.52], [30, 1], [90, 0.81], [12, 0.34])
const IMPORTED = historyAt([30, 1], [30, 1], [90, 1], [30, 1])

const count = (
	tool: string,
	kind: V2MigrationItemCount["kind"],
	found: number,
	rest: Partial<Omit<V2MigrationItemCount, "tool" | "kind" | "found">> = {},
): V2MigrationItemCount => ({
	tool,
	kind,
	kind_name: null,
	found,
	created: 0,
	cannot_move: 0,
	stays: 0,
	skipped: 0,
	matches: 0,
	differs: 0,
	accepted: 0,
	...rest,
})

const FOUND_ITEMS = [
	count("datadog", "dashboard", 48, { cannot_move: 2 }),
	count("posthog", "dashboard", 12),
	count("datadog", "alert", 81, { cannot_move: 3 }),
	count("sentry", "alert", 6),
	count("datadog", "slo", 7),
	count("datadog", "monitor", 14, { cannot_move: 1 }),
	count("sentry", "issue", 1284),
	count("posthog", "other", 3, { stays: 3, kind_name: "Feature flags" }),
]

const CREATED_ITEMS = [
	count("datadog", "dashboard", 48, { created: 46, cannot_move: 2 }),
	count("posthog", "dashboard", 12, { created: 12 }),
	count("datadog", "alert", 81, { created: 78, cannot_move: 3 }),
	count("sentry", "alert", 6, { created: 6 }),
	count("datadog", "slo", 7, { created: 7 }),
	count("datadog", "monitor", 14, { created: 13, cannot_move: 1 }),
	count("sentry", "issue", 1284, { created: 1284 }),
	count("posthog", "other", 3, { stays: 3, kind_name: "Feature flags" }),
]

const HALF_CHECKED_ITEMS = [
	count("datadog", "dashboard", 48, { created: 46, cannot_move: 2, matches: 31, differs: 2 }),
	count("posthog", "dashboard", 12, { created: 12, matches: 12 }),
	count("datadog", "alert", 81, { created: 78, cannot_move: 3, matches: 40, differs: 6 }),
	count("sentry", "alert", 6, { created: 6, matches: 6 }),
	count("datadog", "slo", 7, { created: 7 }),
	count("datadog", "monitor", 14, { created: 13, cannot_move: 1 }),
	count("sentry", "issue", 1284, { created: 1284 }),
	count("posthog", "other", 3, { stays: 3, kind_name: "Feature flags" }),
]

const CHECKED_ITEMS = [
	count("datadog", "dashboard", 48, { created: 46, cannot_move: 2, matches: 44, differs: 2 }),
	count("posthog", "dashboard", 12, { created: 12, matches: 12 }),
	count("datadog", "alert", 81, { created: 78, cannot_move: 3, matches: 74, differs: 4 }),
	count("sentry", "alert", 6, { created: 6, matches: 6 }),
	count("datadog", "slo", 7, { created: 7, matches: 7 }),
	count("datadog", "monitor", 14, { created: 13, cannot_move: 1, matches: 13 }),
	count("sentry", "issue", 1284, { created: 1284 }),
	count("posthog", "other", 3, { stays: 3, kind_name: "Feature flags" }),
]

/** Everything settled: the differences were accepted. */
const SETTLED_ITEMS = Arr.map(CHECKED_ITEMS, (entry) => ({ ...entry, accepted: entry.differs, differs: 0 }))

const pullRequest = (
	number: number,
	purpose: V2MigrationPullRequest["purpose"],
	state: V2MigrationPullRequest["state"],
	openedMinutesAgo: number,
): V2MigrationPullRequest => ({
	object: "migration_pull_request",
	url: `https://github.com/acme/shop/pull/${number}`,
	purpose,
	state,
	title: purpose === "send" ? "Send telemetry to Maple" : "Remove Sentry, Datadog and PostHog",
	opened_at: minutesAgo(openedMinutesAgo),
})

const activity = (
	id: number,
	ago: number,
	actor: V2MigrationActivity["actor"],
	tone: V2MigrationActivity["tone"],
	text: string,
	detail: string | null = null,
): V2MigrationActivity => ({
	object: "migration_activity",
	id: `act_${id}`,
	at: minutesAgo(ago),
	actor,
	tone,
	text,
	detail,
})

/** The same entries as a migration that is further along shows them. */
const earlier = (entries: ReadonlyArray<V2MigrationActivity>, minutes: number) =>
	Arr.map(entries, (entry) => ({
		...entry,
		at: isoTimestamp(
			Num.subtract(
				DateTime.toEpochMillis(DateTime.makeUnsafe(entry.at)),
				Num.multiply(minutes, 60_000),
			),
		),
	}))

const FIND_ACTIVITY = [
	activity(5, 2, "agent", "info", "Counting what PostHog holds"),
	activity(4, 4, "agent", "ok", "Read Datadog", "48 dashboards, 81 alerts, 7 SLOs, 14 monitors"),
	activity(3, 7, "agent", "ok", "Read Sentry", "1,284 open errors, 6 alerts"),
	activity(2, 11, "agent", "info", "Found Sentry, Datadog and PostHog", "In 4 services of acme/shop"),
	activity(1, 12, "agent", "ok", "Connected", "Claude Code"),
]

const PLAN_ACTIVITY = [
	activity(6, 6, "agent", "ok", "Opened pull request #2184", "4 services also send to Maple"),
	...earlier(FIND_ACTIVITY, 20),
]

const IMPORT_ACTIVITY = [
	activity(12, 3, "maple", "ok", "Imported 1.4 GB of Datadog logs", "Dec 5"),
	activity(11, 9, "agent", "warn", "Datadog slowed the export down", "The agent goes on with fewer calls."),
	activity(10, 24, "agent", "ok", "Created 58 dashboards"),
	activity(9, 61, "maple", "ok", "billing is live"),
	activity(8, 95, "maple", "ok", "checkout-api is live"),
	activity(7, 101, "person", "ok", "Merged pull request #2184"),
	...earlier(PLAN_ACTIVITY, 124),
]

const CHECK_ACTIVITY = [
	activity(16, 12, "agent", "ok", "Compared 87 alerts", "80 match, 4 differ"),
	activity(15, 31, "agent", "ok", "Repaired 3 dashboards", "A renamed label left them empty."),
	activity(14, 40, "agent", "info", "Started comparing"),
	activity(13, 1290, "maple", "ok", "The history is in Maple"),
	...earlier(IMPORT_ACTIVITY, 1430),
]

const BASE: V2Migration = {
	object: "migration",
	id: MIGRATION_ID,
	created_at: minutesAgo(16),
	agent_name: null,
	scope: "both",
	connected_at: null,
	agent_last_seen_at: null,
	live_at: null,
	import_approved_at: null,
	import_started_at: null,
	import_finished_at: null,
	import_state: "waiting",
	import_error: null,
	needs_card: false,
	check_started_at: null,
	check_finished_at: null,
	finished_at: null,
	stopped_at: null,
	next_step: { step: "connect", turn: "wait", code: "waiting_for_agent", subject: null, until: null },
	blocker: null,
	history_selection: { ...DEFAULT_MIGRATION_HISTORY_DAYS },
	tools: [],
	services: [],
	history: [],
	item_counts: [],
	alerts_to_turn_on: [],
	pull_requests: [],
	problems: [],
	activity: [],
}

const step = (
	name: MigrationStep,
	turn: MigrationTurn,
	code: MigrationNextStepCode,
	about: Partial<Pick<V2MigrationNextStep, "subject" | "until">> = {},
): V2MigrationNextStep => ({ step: name, turn, code, subject: null, until: null, ...about })

const CONNECTED: V2Migration = {
	...BASE,
	agent_name: "Claude Code",
	connected_at: minutesAgo(12),
	agent_last_seen_at: minutesAgo(1),
	activity: [activity(1, 12, "agent", "ok", "Connected", "Claude Code")],
	next_step: step("find", "agent", "finding_tools"),
}

const FINDING: V2Migration = {
	...CONNECTED,
	tools: [
		SENTRY,
		{ ...DATADOG, state: "reading", signals: [] },
		{ ...POSTHOG, state: "found", signals: [] },
	],
	services: NOT_LIVE,
	item_counts: [
		count("sentry", "alert", 6),
		count("sentry", "dashboard", 4),
		count("sentry", "monitor", 6),
	],
	activity: Arr.drop(FIND_ACTIVITY, 2),
}

const PLANNING: V2Migration = {
	...CONNECTED,
	created_at: minutesAgo(35),
	connected_at: minutesAgo(32),
	tools: TOOLS,
	services: NOT_LIVE,
	history: PLANNED,
	item_counts: FOUND_ITEMS,
	activity: earlier(FIND_ACTIVITY, 20),
	next_step: step("live", "agent", "preparing_pull_request"),
}

const PLANNED_MIGRATION: V2Migration = {
	...PLANNING,
	item_counts: CREATED_ITEMS,
	pull_requests: [pullRequest(2184, "send", "open", 6)],
	activity: PLAN_ACTIVITY,
	next_step: step("live", "person", "merge_pull_request"),
}

const IMPORTING: V2Migration = {
	...PLANNED_MIGRATION,
	created_at: minutesAgo(180),
	connected_at: minutesAgo(176),
	services: ALL_LIVE,
	pull_requests: [pullRequest(2184, "send", "merged", 130)],
	live_at: minutesAgo(95),
	import_approved_at: minutesAgo(94),
	import_started_at: minutesAgo(94),
	import_state: "running",
	history: HALF_IMPORTED,
	item_counts: CREATED_ITEMS,
	activity: IMPORT_ACTIVITY,
	problems: [
		{
			object: "migration_problem",
			at: minutesAgo(9),
			step: "history",
			tool: "datadog",
			problem: "Datadog allows 300 log requests an hour, so the export stopped twice.",
			helped: "Asked for whole hours instead of pages.",
			minutes: 14,
		},
		{
			object: "migration_problem",
			at: minutesAgo(140),
			step: "live",
			tool: null,
			problem: "email-worker starts before its environment is loaded.",
			helped: "Moved the setup into the process entry point.",
			minutes: 6,
		},
	],
	next_step: step("history", "maple", "importing"),
}

const IN_MAPLE: V2Migration = {
	...IMPORTING,
	created_at: minutesAgo(Num.multiply(1.2, DAY)),
	connected_at: minutesAgo(Num.multiply(1.19, DAY)),
	services: servicesLive(1530, 1525, 1519, 1490),
	live_at: minutesAgo(1530),
	import_approved_at: minutesAgo(1529),
	import_started_at: minutesAgo(1529),
	import_finished_at: minutesAgo(1290),
	import_state: "done",
	history: IMPORTED,
	next_step: step("check", "person", "start_check"),
}

const ALERT_NAMES = [
	"Error rate over 2% on refunds",
	"Checkout p95 over 800 ms",
	"Queue depth over 50,000",
	"Postgres connections over 90%",
	"Email bounce rate over 5%",
	"No orders for 10 minutes",
]

const CHECKED: V2Migration = {
	...IN_MAPLE,
	alerts_to_turn_on: Arr.makeBy(80, (index) => ({
		id: `alert-ready-${index}`,
		name: `${ALERT_NAMES[Num.remainder(index, ALERT_NAMES.length)] ?? ""}${index < ALERT_NAMES.length ? "" : `, region ${Num.increment(Num.divideUnsafe(Num.subtract(index, Num.remainder(index, ALERT_NAMES.length)), ALERT_NAMES.length))}`}`,
	})),

	check_started_at: minutesAgo(40),
	check_finished_at: minutesAgo(5),
	item_counts: CHECKED_ITEMS,
	activity: CHECK_ACTIVITY,
	next_step: step("check", "person", "turn_on_alerts"),
}

const REMOVING: V2Migration = {
	...CHECKED,
	alerts_to_turn_on: [],
	next_step: step("remove", "person", "offer_removal"),
}

/** Lines the unit tests and the lab may ask for by the code the API would send. */
export const MIGRATION_AT = {
	waiting_for_agent: {
		...BASE,
		next_step: step("connect", "wait", "waiting_for_agent", { until: minutesAgo(-44) }),
	},
	code_expired: { ...BASE, next_step: step("connect", "problem", "code_expired") },
	agent_quiet: {
		...FINDING,
		agent_last_seen_at: minutesAgo(26),
		next_step: step("find", "problem", "agent_quiet"),
	},
	agent_stuck: {
		...IMPORTING,
		blocker: {
			title: "Datadog refuses the log export",
			detail: "It answers 403 since the key was changed. The agent needs a key that may read logs.",
			reported_at: minutesAgo(4),
		},
		next_step: step("history", "problem", "agent_stuck"),
	},
	answer_questions: { ...CONNECTED, scope: null, next_step: step("find", "person", "answer_questions") },
	finding_tools: CONNECTED,
	needs_access: {
		...FINDING,
		tools: [
			SENTRY,
			{ ...DATADOG, state: "needs_access", signals: [] },
			{ ...POSTHOG, state: "found", signals: [] },
		],
		next_step: step("find", "person", "needs_access", { subject: "Datadog" }),
	},
	reading_tools: {
		...FINDING,
		next_step: step("find", "agent", "reading_tools", { subject: "Datadog" }),
	},
	writing_adapter: {
		...FINDING,
		tools: [...TOOLS, SCOUT],
		item_counts: FOUND_ITEMS,
		services: [
			...NOT_LIVE,
			...Arr.map(["search", "auth", "pricing"], (name) =>
				service(
					name,
					"Node.js",
					"acme/api",
					`services/${name}/otel.ts`,
					["sentry", "scout-apm"],
					null,
				),
			),
		],
		next_step: step("find", "agent", "writing_adapter", { subject: "Scout APM" }),
	},
	no_tool_found: { ...CONNECTED, next_step: step("find", "problem", "no_tool_found") },
	preparing_pull_request: PLANNING,
	pull_request_closed: {
		...PLANNED_MIGRATION,
		pull_requests: [pullRequest(2184, "send", "closed", 60)],
		next_step: step("live", "problem", "pull_request_closed"),
	},
	merge_pull_request: PLANNED_MIGRATION,
	waiting_for_data: {
		...PLANNED_MIGRATION,
		pull_requests: [pullRequest(2184, "send", "merged", 20)],
		next_step: step("live", "maple", "waiting_for_data"),
	},
	nothing_arrived: {
		...PLANNED_MIGRATION,
		pull_requests: [pullRequest(2184, "send", "merged", 90)],
		next_step: step("live", "problem", "nothing_arrived"),
	},
	services_going_live: {
		...IMPORTING,
		services: servicesLive(14, null, null, 9),
		live_at: minutesAgo(14),
		history: PLANNED,
		import_approved_at: null,
		import_started_at: null,
		import_state: "waiting",
		next_step: step("live", "maple", "services_going_live"),
	},
	choose_history: {
		...IMPORTING,
		import_approved_at: null,
		import_started_at: null,
		import_state: "waiting",
		history: PLANNED,
		next_step: step("history", "person", "choose_history"),
	},
	add_card: {
		...IMPORTING,
		needs_card: true,
		import_state: "waiting",
		import_started_at: null,
		history: PLANNED,
		activity: Arr.drop(IMPORT_ACTIVITY, 2),
		next_step: step("history", "problem", "add_card"),
	},
	uploading: {
		...IMPORTING,
		history: historyAt([4, 0.1], [11, 0.3], [90, 0.4], [0, 0]),
		next_step: step("history", "agent", "uploading"),
	},
	waiting_for_last_day: {
		...IMPORTING,
		history: historyAt([29, 0.97], [29, 0.97], [89, 0.99], [27, 0.97]),
		next_step: step("history", "wait", "waiting_for_last_day", { until: minutesAgo(-40) }),
	},
	importing: IMPORTING,
	import_paused: {
		...IMPORTING,
		import_state: "paused",
		next_step: step("history", "wait", "import_paused"),
	},
	import_failed: {
		...IMPORTING,
		import_state: "failed",
		import_error: "The Datadog logs of Dec 5 could not be read",
		next_step: step("history", "problem", "import_failed"),
	},
	service_silent: {
		...IMPORTING,
		services: servicesLive(190, 186, null, 150),
		live_at: minutesAgo(190),
		history: IMPORTED,
		import_state: "done",
		import_finished_at: minutesAgo(20),
		next_step: step("history", "problem", "service_silent", { subject: "email-worker" }),
	},
	waiting_to_check: {
		...IN_MAPLE,
		services: servicesLive(68, 63, 57, 31),
		live_at: minutesAgo(68),
		import_finished_at: minutesAgo(2),
		next_step: step("check", "wait", "waiting_to_check", { until: minutesAgo(-48) }),
	},
	start_check: IN_MAPLE,
	checking: {
		...IN_MAPLE,
		check_started_at: minutesAgo(40),
		item_counts: HALF_CHECKED_ITEMS,
		activity: CHECK_ACTIVITY,
		next_step: step("check", "agent", "checking"),
	},
	waiting_for_rest: {
		...IN_MAPLE,
		check_started_at: minutesAgo(40),
		item_counts: HALF_CHECKED_ITEMS,
		activity: CHECK_ACTIVITY,
		next_step: step("check", "wait", "waiting_for_rest", { until: minutesAgo(-1060) }),
	},
	turn_on_alerts: CHECKED,
	review_check: { ...CHECKED, alerts_to_turn_on: [], next_step: step("check", "person", "review_check") },
	offer_removal: REMOVING,
	merge_removal: {
		...REMOVING,
		pull_requests: [...REMOVING.pull_requests, pullRequest(2191, "remove", "open", 8)],
		next_step: step("remove", "person", "merge_removal"),
	},
	finished: {
		...REMOVING,
		item_counts: SETTLED_ITEMS,
		pull_requests: [...REMOVING.pull_requests, pullRequest(2191, "remove", "merged", 30)],
		finished_at: minutesAgo(3),
		next_step: step("remove", "done", "finished"),
	},
	stopped: {
		...IMPORTING,
		stopped_at: minutesAgo(2),
		next_step: step("history", "done", "stopped"),
	},
} as const satisfies { readonly [Code in Exclude<MigrationNextStepCode, "copy_prompt">]: V2Migration }

const PLAN = MIGRATION_AT.merge_pull_request

/** Two tools wait for a key at the same time, one without a page for it. */
export const TWO_KEYS: V2Migration = {
	...MIGRATION_AT.needs_access,
	tools: [
		SENTRY,
		{
			...DATADOG,
			state: "needs_access",
			signals: [],
			note: "Missing: DD_APP_KEY. How: Organization Settings, Service Accounts, a service account, New Token, with the scopes logs_read_data, metrics_read and dashboards_read",
		},
		{ ...SCOUT, state: "needs_access", signals: [], note: null, access_url: null },
	],
}

/** Two repositories: one pull request each, one on a host whose addresses we can't read. */
export const TWO_PULL_REQUESTS: V2Migration = {
	...PLAN,
	pull_requests: [
		...PLAN.pull_requests,
		{
			...pullRequest(12, "send", "open", 4),
			url: "https://git.example.com/web/portal/pulls/12",
			title: null,
		},
	],
}

/** The row for a tool that holds `days` of it, at the same amount a day. */
const holding = (row: V2MigrationHistory, days: number): V2MigrationHistory => ({
	...row,
	available_days: days,
	available_records:
		row.available_records === null || row.available_days === null
			? null
			: Num.round(Num.multiply(row.available_records, Num.divideUnsafe(days, row.available_days)), 0),
})

/** Two tools with the same signals, and more history than Maple keeps. */
export const SHARED_SIGNALS: V2Migration = {
	...PLAN,
	tools: Arr.map(TOOLS, (tool) =>
		tool.id === "sentry" ? { ...tool, signals: [...tool.signals, ...DATADOG.signals] } : tool,
	),
	history: Arr.flatMap(PLANNED, (row) => {
		if (row.signal !== "logs" && row.signal !== "metrics") return [row]
		return [holding(row, 90), { ...holding(row, row.signal === "logs" ? 14 : 90), tool: "sentry" }]
	}),
}

/** The card is missing in the middle of the import. */
export const CARD_IN_IMPORT: V2Migration = {
	...IMPORTING,
	needs_card: true,
	next_step: step("history", "problem", "add_card"),
}

/** Names no layout can count on, and a tool we have no adapter for beside one of ours. */
export const LONG_NAMES: V2Migration = {
	...IMPORTING,
	tools: [
		SENTRY,
		{
			...DATADOG,
			name: "Datadog EU, the organization of the platform and infrastructure department",
		},
		{ ...POSTHOG, name: "PostHog_self_hosted_analytics_for_the_customer_portal_production" },
		{ ...SCOUT, state: "read" },
	],
	services: [
		...ALL_LIVE,
		service(
			"customer-portal-subscription-renewal-notification-dispatcher-eu-central-1",
			"Java 21 with Spring Boot",
			"acme/customer-portal-subscription-renewal-notification-dispatcher",
			"services/customer-portal/subscriptions/src/main/java/com/acme/portal/Telemetry.java",
			["sentry", "datadog", "posthog", "scout-apm"],
			null,
		),
	],
	activity: [
		activity(
			99,
			1,
			"agent",
			"warn",
			"Left out customer_portal_subscription_renewal_notification_dispatcher_duration_seconds_bucket",
			"The metric has more than 100,000 series, so the agent imports its hourly sums and leaves the single series in the old tool.",
		),
		...IMPORT_ACTIVITY,
	],
}

const DASHBOARD_NAMES = [
	"Checkout overview",
	"API latency by route",
	"Queue depth",
	"Postgres health",
	"Email delivery",
	"Payments by provider",
]

const item = (options: Partial<V2MigrationItem> & Pick<V2MigrationItem, "id" | "name">): V2MigrationItem => ({
	object: "migration_item",
	tool: "datadog",
	kind: "dashboard",
	kind_name: null,
	detail: null,
	source_id: options.id,
	source_url: `https://app.datadoghq.com/dashboard/${options.id}`,
	state: "created",
	reason: null,
	maple_url: `/dashboards/${options.id}`,
	check_state: "matches",
	check: null,
	...options,
})

const part = (
	name: string,
	expected: number | null,
	actual: number | null,
	rest: Partial<MigrationCheckPart> = {},
): MigrationCheckPart => ({ name, expected, actual, unit: null, matches: true, note: null, ...rest })

const compared = (
	parts: ReadonlyArray<MigrationCheckPart>,
	summary: string,
	note: string | null = null,
): V2MigrationItem["check"] => ({
	expected: parts.length === 1 ? (parts[0]?.expected ?? null) : null,
	actual: parts.length === 1 ? (parts[0]?.actual ?? null) : null,
	summary,
	note,
	parts,
	from: isoTimestamp(daysAgo(1)),
	to: isoTimestamp(MIGRATION_NOW),
	checked_at: minutesAgo(12),
})

/** One widget off, one the agent sent no number for, one that failed, and the kinds that match. */
const LATENCY_PARTS = [
	part("Requests", 1_940_000, 1_938_212, { note: "Total of the period" }),
	part("p99 latency", 842, 793, { unit: "duration_ms", matches: false }),
	part("p50 latency", 48, 47.6, { unit: "duration_ms" }),
	part("Error rate", 0.42, 0.42, { unit: "percent_100", note: "Average of its points" }),
	part("Slowest routes", null, 10, { note: "Ran without error. Rows" }),
	part("Apdex by route", null, 0.93, {
		matches: false,
		note: "Not compared: the old tool's number was not sent",
	}),
	part("Traffic by region", 6, null, {
		matches: false,
		note: "Maple can't compare this kind of widget. Look at both",
	}),
	part("Refunds", null, null, { note: "Total of the period" }),
]

/** What the list opens with: one of everything that can become of an item, then a page of dashboards. */
export const MIGRATION_ITEMS: ReadonlyArray<V2MigrationItem> = [
	item({
		id: "alert-error-rate",
		kind: "alert",
		name: "Error rate over 2% on checkout",
		check_state: "differs",
		check: compared(
			[part("fired", 12, 31, { matches: false, note: "Replayed over the period" })],
			"Times fired: 12 in the old tool, 31 in Maple",
			"Maple also counts requests that timed out.",
		),
	}),
	item({
		id: "dash-latency",
		name: "API latency by route",
		check_state: "differs",
		check: compared(
			LATENCY_PARTS,
			"3 of 8 widgets differ",
			"The p99 is lower: Datadog rounds it to the next bucket.",
		),
	}),
	...Arr.map(["Checkout is slow", "Kafka lag is high", "Node memory is high"], (name, index) =>
		item({
			id: `alert-differs-${index}`,
			kind: "alert",
			name,
			check_state: "differs",
			check: compared(
				[part("fired", index, Num.sum(index, 2), { matches: false })],
				"Fired more often",
				"Maple also counts requests that timed out.",
			),
		}),
	),
	item({
		id: "dash-payments",
		name: "Payments by provider",
		check_state: "differs",
		check: compared(
			[part("p99 latency", 210, 203, { unit: "duration_ms", matches: false })],
			"1 of 6 widgets differs",
			"The p99 is lower: Datadog rounds it to the next bucket.",
		),
	}),
	item({
		id: "dash-host-map",
		name: "Host map, all regions",
		state: "cannot_move",
		reason: "Maple has no host map widget.",
		maple_url: null,
		check_state: "unchecked",
	}),
	item({
		id: "alert-anomaly",
		kind: "alert",
		name: "Anomaly: orders per minute",
		state: "cannot_move",
		reason: "It uses a seasonal forecast that Maple does not have.",
		maple_url: null,
		check_state: "unchecked",
	}),
	item({
		id: "replays",
		tool: "posthog",
		kind: "other",
		kind_name: "Feature flags",
		name: "new-checkout",
		state: "stays",
		reason: "Maple has no feature flags, so they stay in PostHog.",
		maple_url: null,
		check_state: "unchecked",
	}),
	item({
		id: "slo-checkout",
		kind: "slo",
		name: "Checkout availability 99.9%",
		check: compared(
			[
				part("attainment", 99.93, 99.93, {
					unit: "percent_100",
					note: "Good requests of the period, in percent",
				}),
			],
			"The same as in the old tool",
		),
	}),
	item({ id: "monitor-home", kind: "monitor", name: "https://shop.example.com", check_state: "unchecked" }),
	item({
		id: "alert-queue",
		kind: "alert",
		name: "Queue depth over 10,000",
		check_state: "accepted",
		check: compared(
			[part("fired", 4, 6, { matches: false, note: "Replayed over the period" })],
			"Times fired: 4 in the old tool, 6 in Maple",
			"Maple counts per minute, Datadog per five minutes.",
		),
	}),
	...Arr.makeBy(42, (index) =>
		item({
			id: `dash-${index}`,
			name: `${DASHBOARD_NAMES[Num.remainder(index, DASHBOARD_NAMES.length)] ?? ""} ${Num.increment(index)}`,
			detail: `${Num.sum(4, Num.remainder(index, 9))} widgets, folder Payments`,
			check: compared(
				[
					part("p95 latency", 412, Num.subtract(412, Num.remainder(index, 8)), {
						unit: "duration_ms",
					}),
					part("Requests", 1_940_000, 1_938_212),
				],
				"All 2 widgets match",
			),
		}),
	),
]

const dayOf = (
	tool: string,
	signal: MigrationHistorySignal,
	records: number,
	ago: number,
	mapleRecords: number | null = records,
): V2MigrationDay => ({
	object: "migration_day",
	tool,
	signal,
	day: dayAt(daysAgo(ago)),
	uploaded: true,
	source_records: records,
	uploaded_records: records,
	imported_records: records,
	cut_records: 0,
	refused_records: 0,
	maple_records: mapleRecords,
	error: null,
})

/** Every day the same, but one of the logs. */
export const MIGRATION_DAYS: ReadonlyArray<V2MigrationDay> = [
	...Arr.makeBy(30, (index) => dayOf("sentry", "traces", 466_000, Num.increment(index))),
	...Arr.makeBy(30, (index) =>
		dayOf("datadog", "logs", 17_000_000, Num.increment(index), index === 17 ? 12_400_000 : 17_000_000),
	),
]

/** One tool, one alert, and everything the same. */
export const ALL_THE_SAME: V2Migration = {
	...CHECKED,
	tools: [DATADOG],
	history: Arr.filter(IMPORTED, (row) => row.tool === "datadog" && row.signal === "logs"),
	alerts_to_turn_on: [{ id: "alert-only", name: "Checkout error rate" }],
	item_counts: [
		{ ...count("datadog", "dashboard", 6), created: 6, matches: 6 },
		{ ...count("datadog", "alert", 1), created: 1, matches: 1 },
	],
}

export const ALL_THE_SAME_ITEMS: ReadonlyArray<V2MigrationItem> = [
	item({
		id: "alert-only",
		kind: "alert",
		name: "Checkout error rate",
		check: compared([part("fired", 3, 3)], "The same as in the old tool"),
	}),
	...Arr.take(
		Arr.filter(
			MIGRATION_ITEMS,
			({ kind, check_state }) => kind === "dashboard" && check_state === "matches",
		),
		6,
	),
]

export const ALL_THE_SAME_DAYS = Arr.makeBy(30, (index) =>
	dayOf("datadog", "logs", 17_000_000, Num.increment(index)),
)

const summaryOf = (migration: V2Migration, usage: number): V2MigrationSummary => ({
	object: "migration_summary",
	id: migration.id,
	created_at: migration.created_at,
	finished_at: migration.finished_at,
	stopped_at: migration.stopped_at,
	tools: Arr.map(migration.tools, ({ id, name }) => ({ id, name })),
	next_step: migration.next_step,
	usage_usd: usage,
	items_created: Num.sumAll(
		Arr.map(
			Arr.filter(migration.item_counts, (entry) => presentKinds(migration).includes(entry.kind)),
			(entry) => entry.created,
		),
	),
})

/** The Settings list: one open, one done, one stopped. */
export const MIGRATION_SUMMARIES: ReadonlyArray<V2MigrationSummary> = [
	summaryOf(MIGRATION_AT.merge_pull_request, 0),
	{
		...summaryOf(MIGRATION_AT.finished, 131),
		id: FIRST_ID,
		created_at: isoTimestamp(daysAgo(41)),
		finished_at: isoTimestamp(daysAgo(39)),
	},
	{
		...summaryOf(MIGRATION_AT.stopped, 0.4),
		id: MigrationId.make("0199b1c4-0000-7000-8000-000000000003"),
		created_at: isoTimestamp(daysAgo(60)),
		stopped_at: isoTimestamp(daysAgo(60)),
		tools: [{ id: "signoz", name: "SigNoz" }],
		items_created: 0,
	},
]
