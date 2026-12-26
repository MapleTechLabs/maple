// A migration: an organization moving from its current observability tools to Maple. A coding agent
// does the work and reports it, Maple imports the history, and the dashboard follows both.
// Only facts are stored; whose turn it is follows from them (`./next-step`).

import { MigrationId } from "@maple/primitives"
import { Array as Arr, Number as Num, Schema, String as Str } from "effect"
import { HttpTaggedError } from "../http/error-policy"

/** The steps in the order the dashboard shows them. */
export const MIGRATION_STEPS = ["connect", "find", "live", "history", "check", "remove"] as const
export const MigrationStep = Schema.Literals(MIGRATION_STEPS)
export type MigrationStep = typeof MigrationStep.Type

/** What the person wants to move. `history` changes no code, `live` imports nothing. */
export const MigrationScope = Schema.Literals(["both", "live", "history"])
export type MigrationScope = typeof MigrationScope.Type

/** Telemetry with a past: imported day by day and billed as any other telemetry. */
export const MIGRATION_HISTORY_SIGNALS = ["logs", "traces", "metrics", "events"] as const
export const MigrationHistorySignal = Schema.Literals(MIGRATION_HISTORY_SIGNALS)
export type MigrationHistorySignal = typeof MigrationHistorySignal.Type

/** What an uploaded file may hold: history, or the tool's error issues. */
export const MigrationFileSignal = Schema.Literals([...MIGRATION_HISTORY_SIGNALS, "issues"])
export type MigrationFileSignal = typeof MigrationFileSignal.Type

/** Days of history selected when the plan is first made. The person can change them until the import starts. */
export const DEFAULT_MIGRATION_HISTORY_DAYS = {
	logs: 30,
	traces: 30,
	metrics: 90,
	events: 30,
} as const satisfies Record<MigrationHistorySignal, number>

/** The periods offered per signal. 0 imports nothing. */
export const MIGRATION_HISTORY_DAY_OPTIONS = [0, 7, 14, 30, 60, 90, 180, 365] as const
export const MigrationHistoryDays = Schema.Literals(MIGRATION_HISTORY_DAY_OPTIONS)
export type MigrationHistoryDays = typeof MigrationHistoryDays.Type

/** The ingest gateway takes product events of the last 30 days. Less two, for the time an import needs. */
const EVENT_DAYS_MAX = 28

/** How far back an import goes at most: what Maple would delete right away is not worth sending. */
export const keptHistoryDays = (
	signal: MigrationHistorySignal,
	retention: { readonly [Signal in MigrationHistorySignal]: number },
): number => (signal === "events" ? Num.min(EVENT_DAYS_MAX, retention.events) : retention[signal])

export const MigrationHistorySelection = Schema.Struct({
	logs: MigrationHistoryDays,
	traces: MigrationHistoryDays,
	metrics: MigrationHistoryDays,
	events: MigrationHistoryDays,
})
export type MigrationHistorySelection = typeof MigrationHistorySelection.Type

/** A tool's machine name: `sentry`, `grafana-loki`. */
export const MIGRATION_TOOL_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/
export const MigrationToolSlug = Schema.String.check(Schema.isPattern(MIGRATION_TOOL_PATTERN)).annotate({
	identifier: "MigrationToolSlug",
	description: "The tool's short name: lowercase letters, digits and dashes.",
	examples: ["sentry"],
})

/** Tools Maple ships an adapter for. Any other tool works too: the agent writes its adapter. */
export const READY_MIGRATION_TOOLS = ["sentry", "posthog", "signoz"] as const

/** The tool whose adapter this one uses: `datadog-eu` is a second account of `datadog`. */
export const readyMigrationToolOf = (tool: string) =>
	Arr.findFirst(READY_MIGRATION_TOOLS, (ready) => tool === ready || Str.startsWith(`${ready}-`)(tool))

export const MigrationToolState = Schema.Literals(["found", "needs_access", "reading", "read", "skipped"])
export type MigrationToolState = typeof MigrationToolState.Type

/** `ready`: the adapter Maple ships. `written`: the agent wrote one to the spec. */
export const MigrationAdapterKind = Schema.Literals(["ready", "written"])
export type MigrationAdapterKind = typeof MigrationAdapterKind.Type

/** What a tool still holds of one signal, as its adapter counted it. */
export const MigrationToolSignal = Schema.Struct({
	signal: MigrationFileSignal,
	/** Days of history the tool can still hand out. Null when it could not be read. */
	days: Schema.NullOr(Schema.Number),
	records: Schema.NullOr(Schema.Number),
	bytes: Schema.NullOr(Schema.Number),
	/** Why it can't be imported, or null when it can. */
	unavailable: Schema.NullOr(Schema.String),
})
export type MigrationToolSignal = typeof MigrationToolSignal.Type

export const MigrationItemKind = Schema.Literals(["dashboard", "alert", "slo", "monitor", "issue", "other"])
export type MigrationItemKind = typeof MigrationItemKind.Type

/**
 * `found`: seen in the tool, nothing done yet. `created`: exists in Maple. `cannot_move`: Maple has no
 * equal. `stays`: a product Maple does not have, so it stays in the tool. `skipped`: left out on purpose.
 */
export const MigrationItemState = Schema.Literals(["found", "created", "cannot_move", "stays", "skipped"])
export type MigrationItemState = typeof MigrationItemState.Type

/** Whether an item shows the same numbers as its original. `accepted`: it differs and a person said that is fine. */
export const MigrationCheckState = Schema.Literals(["unchecked", "matches", "differs", "accepted"])
export type MigrationCheckState = typeof MigrationCheckState.Type

/** One number of a comparison: a dashboard's widget, how often an alert fired, an SLO's attainment. */
export const MigrationCheckPart = Schema.Struct({
	name: Schema.String,
	/** What the tool showed and what Maple shows. Null when there is no number. */
	expected: Schema.NullOr(Schema.Number),
	actual: Schema.NullOr(Schema.Number),
	/** Maple's display unit, or null for a plain number. */
	unit: Schema.NullOr(Schema.String),
	matches: Schema.Boolean,
	/** What the number is, or why there is none. */
	note: Schema.NullOr(Schema.String),
})
export type MigrationCheckPart = typeof MigrationCheckPart.Type

export const MigrationItemCheck = Schema.Struct({
	/** The numbers of an item with one part, else null. */
	expected: Schema.NullOr(Schema.Number),
	actual: Schema.NullOr(Schema.Number),
	/** One line a person can read: "2 of 8 widgets differ". */
	summary: Schema.NullOr(Schema.String),
	/** Why the numbers differ, in the agent's words. */
	note: Schema.NullOr(Schema.String),
	parts: Schema.Array(MigrationCheckPart),
	fromMs: Schema.Number,
	toMs: Schema.Number,
	checkedAt: Schema.Number,
})
export type MigrationItemCheck = typeof MigrationItemCheck.Type

/** `send`: the services also send to Maple. `remove`: the old tools leave the code. */
export const MigrationPullRequestPurpose = Schema.Literals(["send", "remove"])
export type MigrationPullRequestPurpose = typeof MigrationPullRequestPurpose.Type

export const MigrationPullRequestState = Schema.Literals(["open", "merged", "closed"])
export type MigrationPullRequestState = typeof MigrationPullRequestState.Type

export const MigrationImportState = Schema.Literals(["waiting", "running", "paused", "failed", "done"])
export type MigrationImportState = typeof MigrationImportState.Type

/** `stored`: checked and kept, not imported yet. */
export const MigrationFileState = Schema.Literals(["stored", "importing", "imported", "failed"])
export type MigrationFileState = typeof MigrationFileState.Type

export const MigrationActor = Schema.Literals(["agent", "maple", "person"])
export type MigrationActor = typeof MigrationActor.Type

export const MigrationActivityTone = Schema.Literals(["ok", "info", "warn", "problem"])
export type MigrationActivityTone = typeof MigrationActivityTone.Type

/** The agent can't go on: shown to the person with ways to reach us. */
export const MigrationBlocker = Schema.Struct({
	step: MigrationStep,
	title: Schema.String,
	detail: Schema.NullOr(Schema.String),
	reportedAt: Schema.Number,
})
export type MigrationBlocker = typeof MigrationBlocker.Type

/** When a service's live data first arrived, per signal. Imports of that service end there. */
export const MigrationLiveSince = Schema.Struct({
	traces: Schema.NullOr(Schema.Number),
	logs: Schema.NullOr(Schema.Number),
	metrics: Schema.NullOr(Schema.Number),
})
export type MigrationLiveSince = typeof MigrationLiveSince.Type

const KnownDays = Schema.Array(Schema.String)
export const MigrationKnownDays = Schema.Struct({ traces: KnownDays, logs: KnownDays, metrics: KnownDays })
export type MigrationKnownDays = typeof MigrationKnownDays.Type

export const NOT_LIVE_YET: MigrationLiveSince = { traces: null, logs: null, metrics: null }

const SECOND_MS = 1000
const MINUTE_MS = Num.multiply(60, SECOND_MS)
const HOUR_MS = Num.multiply(60, MINUTE_MS)
export const MIGRATION_DAY_MS = Num.multiply(24, HOUR_MS)

/** How long a code connects an agent. Single use: afterwards the agent has a key of its own. */
export const MIGRATION_CODE_TTL_MS = HOUR_MS
/** An agent this long without a call is probably waiting in its chat, or closed. */
export const MIGRATION_AGENT_QUIET_MS = Num.multiply(20, MINUTE_MS)
/** Merged this long without data: something is wrong with the deploy or the key. */
export const MIGRATION_NOTHING_ARRIVED_MS = Num.multiply(40, MINUTE_MS)
/** The other services arrived this long ago: a service still missing needs a look. */
export const MIGRATION_SERVICE_SILENT_MS = Num.multiply(2, HOUR_MS)
/** A day is sent this long after it is over: old tools get some records late. */
export const MIGRATION_LATE_RECORDS_MS = HOUR_MS
/** Without imported history, both tools need this much of the same live data before they are compared. */
export const MIGRATION_CHECK_AFTER_MS = Num.multiply(24, HOUR_MS)
/** With imported history: live data that is compared on its own, since the history says nothing about it. */
export const MIGRATION_LIVE_CHECK_MS = HOUR_MS
/** How many days the agent compares, when both tools hold that many. */
export const MIGRATION_CHECK_DAYS = 7
/** A finished migration stays in the sidebar this long, then only in Settings. */
export const MIGRATION_SIDEBAR_AFTER_MS = Num.multiply(7, MIGRATION_DAY_MS)

export const MIGRATION_NOTE_MAX = 500
/** A problem the agent describes, or what solved it. */
export const MIGRATION_PROBLEM_MAX = 1000
export const MIGRATION_NAME_MAX = 200
/** The name of a kind Maple does not know, such as "Contact points". */
export const MIGRATION_KIND_NAME_MAX = 40
export const MIGRATION_URL_MAX = 2000
export const MIGRATION_TOOLS_MAX = 20
export const MIGRATION_SERVICES_MAX = 500
/** Items in one report. A migration may hold more. */
export const MIGRATION_ITEMS_PER_REPORT = 100
export const MIGRATION_ITEMS_MAX = 5000
/** Issues of a migration, over all its tools. */
export const MIGRATION_ISSUES_MAX = 20_000
/** The oldest day a file can be of: the longest period offered, and a day for the time zone. */
export const MIGRATION_OLDEST_DAY = 366
/** Decompressed bytes that may wait for their import. The runner goes on when there is room again. */
export const MIGRATION_WAITING_BYTES_MAX = 50_000_000_000
/** Widgets of a dashboard one comparison works out. */
export const MIGRATION_CHECK_PARTS_MAX = 40

export class MigrationNotFoundError extends HttpTaggedError<MigrationNotFoundError>()(
	"@maple/http/errors/MigrationNotFoundError",
	{ message: Schema.String },
	{
		status: 404,
		code: "migration_not_found",
		title: "No migration",
		message: "There is no such migration. Start one from Settings, Migrations.",
		retry: "never",
		recovery: "none",
		exposure: "public_message",
	},
) {}

/** The migration is finished or stopped, or already past the point where this can change. */
export class MigrationConflictError extends HttpTaggedError<MigrationConflictError>()(
	"@maple/http/errors/MigrationConflictError",
	{ message: Schema.String, migrationId: Schema.NullOr(MigrationId) },
	{
		status: 409,
		code: "migration_conflict",
		title: "The migration can't change like this",
		message: "The migration has moved on. Load it again.",
		retry: "never",
		recovery: "none",
		exposure: "public_message",
	},
) {}

export class MigrationInvalidError extends HttpTaggedError<MigrationInvalidError>()(
	"@maple/http/errors/MigrationInvalidError",
	{ message: Schema.String },
	{
		status: 400,
		code: "migration_invalid",
		title: "Invalid migration report",
		message: "The report can't be used.",
		retry: "never",
		recovery: "fix_request",
		exposure: "public_message",
	},
) {}

export class MigrationRateLimitedError extends HttpTaggedError<MigrationRateLimitedError>()(
	"@maple/http/errors/MigrationRateLimitedError",
	{ message: Schema.String },
	{
		status: 429,
		code: "migration_rate_limited",
		title: "Too many prompts",
		message: "Too many prompts were copied in a short time. Wait a minute and copy it again.",
		retry: "backoff",
		recovery: "retry",
		exposure: "public_message",
	},
) {}

/** Enough files wait for their import. The runner goes on by itself after the time given. */
export class MigrationImportBusyError extends HttpTaggedError<MigrationImportBusyError>()(
	"@maple/http/errors/MigrationImportBusyError",
	{ message: Schema.String },
	{
		status: 429,
		code: "migration_import_busy",
		title: "Enough history waits in Maple",
		message: "The runner goes on by itself in a minute. Nothing to do.",
		retryAfterSeconds: 60,
		retry: "after",
		recovery: "retry",
		exposure: "public_message",
	},
) {}

export class MigrationsDisabledError extends HttpTaggedError<MigrationsDisabledError>()(
	"@maple/http/errors/MigrationsDisabledError",
	{ message: Schema.String },
	{
		status: 403,
		code: "migrations_disabled",
		title: "Migrations are not available",
		message: "Migrations are not available to this organization yet.",
		retry: "never",
		recovery: "none",
		exposure: "public_message",
	},
) {}

export class MigrationUnavailableError extends HttpTaggedError<MigrationUnavailableError>()(
	"@maple/http/errors/MigrationUnavailableError",
	{ message: Schema.String, operation: Schema.String, cause: Schema.Defect() },
	{
		status: 503,
		code: "migration_unavailable",
		title: "Migrations are temporarily unavailable",
		message: "Migrations are temporarily unavailable. Try again in a few seconds.",
		retry: "backoff",
		recovery: "retry",
		exposure: "redacted",
	},
) {}
