import * as PG from "@maple-dev/effect-orm/postgres"
import { ApiKeyId, MigrationId, OrgId, UserId } from "@maple/primitives"
import {
	MigrationActivityTone,
	MigrationActor,
	MigrationAdapterKind,
	MigrationBlocker,
	MigrationCheckState,
	MigrationFileSignal,
	MigrationFileState,
	MigrationHistorySelection,
	MigrationImportState,
	MigrationItemCheck,
	MigrationItemKind,
	MigrationItemState,
	MigrationKnownDays,
	MigrationLiveSince,
	MigrationPullRequestPurpose,
	MigrationPullRequestState,
	MigrationScope,
	MigrationStep,
	MigrationToolSignal,
	MigrationToolState,
} from "@maple/domain/migration/model"
import { Schema } from "effect"

const migrationId = PG.column(PG.brand(PG.text, MigrationId), { name: "migration_id" })
const orgId = PG.column(PG.brand(PG.text, OrgId), { name: "org_id" })
const createdAt = PG.column(PG.timestamptzMillis, { name: "created_at" })
const updatedAt = PG.column(PG.timestamptzMillis, { name: "updated_at" })

const migrationsColumns = {
	id: PG.brand(PG.text, MigrationId),
	orgId,
	createdBy: PG.column(PG.brand(PG.text, UserId), { name: "created_by" }),
	/** The agent as it names itself, "Claude Code". */
	agentName: PG.column(PG.nullable(PG.text), { name: "agent_name" }),
	connectedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "connected_at" }),
	agentLastSeenAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "agent_last_seen_at" }),
	/** What moves, as the person told the agent. Null until they did. */
	scope: PG.nullable(PG.brand(PG.text, MigrationScope)),
	readFinishedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "read_finished_at" }),
	blocker: PG.nullable(PG.jsonb(MigrationBlocker)),
	history: PG.jsonb(MigrationHistorySelection),
	/** A person went on to the history while some services still sent nothing. */
	liveContinuedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "live_continued_at" }),
	/** A person saw what the import costs and started it. Nothing is imported before. */
	importApprovedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "import_approved_at" }),
	importState: PG.column(PG.brand(PG.text, MigrationImportState), { name: "import_state" }),
	importStartedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "import_started_at" }),
	importFinishedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "import_finished_at" }),
	importError: PG.column(PG.nullable(PG.text), { name: "import_error" }),
	/** The history does not fit the trial or plan: nothing more is imported until this is false. */
	needsCard: PG.column(PG.bool, { name: "needs_card", default: false }),
	checkStartedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "check_started_at" }),
	checkFinishedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "check_finished_at" }),
	/** A person said which of the alerts that match to turn on: the rest stay off. */
	alertsDecidedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "alerts_decided_at" }),
	/** A person is done with what the check left for them. */
	reviewedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "reviewed_at" }),
	finishedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "finished_at" }),
	stoppedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "stopped_at" }),
	/** The poller's turn on this migration: overlap guard, backoff and failures in a row. */
	leaseUntil: PG.column(PG.nullable(PG.timestamptzMillis), { name: "lease_until" }),
	nextAttemptAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "next_attempt_at" }),
	consecutiveFailures: PG.column(PG.int4, { name: "consecutive_failures", default: 0 }),
	/** When the warehouse was last asked for live data: import turns come far more often. */
	liveLookedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "live_looked_at" }),
	/** Claimed before sending, so each email goes out at most once. */
	historyEmailAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "history_email_at" }),
	checkEmailAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "check_email_at" }),
	/** About the last problem: a silent service or a failed import. */
	silentEmailAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "silent_email_at" }),
	createdAt,
	updatedAt,
}
type MigrationsColumns = PG.ColumnsOf<typeof migrationsColumns>

/** An organization's move from other tools to Maple. Facts only: whose turn it is follows from them. */
export const Migrations = PG.table("migrations", {
	columns: migrationsColumns,
	primaryKey: ["id"],
	indexes: [
		PG.index("migrations_org_created_idx", ["orgId", "createdAt"]),
		// One open migration per organization, also when two people start one at once.
		PG.uniqueIndex<MigrationsColumns>("migrations_org_open_unq", ["orgId"], {
			where: ($) => $.finishedAt.isNull().and($.stoppedAt.isNull()),
		}),
	],
	tenantColumn: "orgId",
})
export type MigrationRow = PG.SelectRowOf<typeof Migrations>

/** One copied prompt: the code in it, and the key the agent got for it. */
export const MigrationAgents = PG.table("migration_agents", {
	columns: {
		id: PG.text,
		orgId,
		migrationId,
		createdBy: PG.column(PG.brand(PG.text, UserId), { name: "created_by" }),
		codeHash: PG.column(PG.text, { name: "code_hash" }),
		codeExpiresAt: PG.column(PG.timestamptzMillis, { name: "code_expires_at" }),
		apiKeyId: PG.column(PG.nullable(PG.brand(PG.text, ApiKeyId)), { name: "api_key_id" }),
		createdAt,
	},
	primaryKey: ["id"],
	indexes: [
		PG.uniqueIndex("migration_agents_code_hash_unq", ["codeHash"]),
		PG.index("migration_agents_org_api_key_idx", ["orgId", "apiKeyId"]),
		PG.index("migration_agents_migration_idx", ["migrationId", "createdAt"]),
	],
	tenantColumn: "orgId",
})
export type MigrationAgentRow = PG.SelectRowOf<typeof MigrationAgents>

/** A tool the organization uses today. */
export const MigrationTools = PG.table("migration_tools", {
	columns: {
		orgId,
		migrationId,
		tool: PG.text,
		name: PG.text,
		state: PG.brand(PG.text, MigrationToolState),
		adapter: PG.brand(PG.text, MigrationAdapterKind),
		signals: PG.jsonb(Schema.Array(MigrationToolSignal)),
		/** What the agent needs from the person, or a short remark. */
		note: PG.nullable(PG.text),
		/** Where the person creates the access the agent asks for. */
		accessUrl: PG.column(PG.nullable(PG.text), { name: "access_url" }),
		createdAt,
		updatedAt,
	},
	primaryKey: ["migrationId", "tool"],
	tenantColumn: "orgId",
})
export type MigrationToolRow = PG.SelectRowOf<typeof MigrationTools>

/** A service in the code that moves over. */
export const MigrationServices = PG.table("migration_services", {
	columns: {
		orgId,
		migrationId,
		/** The `service.name` it sends to Maple under. */
		service: PG.text,
		runtime: PG.nullable(PG.text),
		setupPath: PG.column(PG.nullable(PG.text), { name: "setup_path" }),
		/** `acme/shop`. Null when the agent did not say. */
		repository: PG.nullable(PG.text),
		tools: PG.jsonb(Schema.Array(Schema.String)),
		skipped: PG.column(PG.bool, { default: false }),
		liveSince: PG.column(PG.jsonb(MigrationLiveSince), { name: "live_since" }),
		/**
		 * UTC days Maple already had data of this service when the import began, from an earlier migration
		 * or a trial. They are left out. Null until looked up.
		 */
		knownDays: PG.column(PG.nullable(PG.jsonb(MigrationKnownDays)), { name: "known_days" }),
		createdAt,
		updatedAt,
	},
	primaryKey: ["migrationId", "service"],
	tenantColumn: "orgId",
})
export type MigrationServiceRow = PG.SelectRowOf<typeof MigrationServices>

/** Everything that isn't telemetry: each dashboard, alert, SLO and monitor, and what became of it. */
export const MigrationItems = PG.table("migration_items", {
	columns: {
		id: PG.text,
		orgId,
		migrationId,
		tool: PG.text,
		kind: PG.brand(PG.text, MigrationItemKind),
		/** What the tool calls the kind, for one Maple has no word for: "Contact points". */
		kindName: PG.column(PG.nullable(PG.text), { name: "kind_name" }),
		/** The item's id in the tool. */
		sourceId: PG.column(PG.text, { name: "source_id" }),
		sourceUrl: PG.column(PG.nullable(PG.text), { name: "source_url" }),
		name: PG.text,
		/** One line about it: "12 panels, folder Payments". */
		detail: PG.nullable(PG.text),
		state: PG.brand(PG.text, MigrationItemState),
		/** Why it can't move or stays. */
		reason: PG.nullable(PG.text),
		/** The Maple object's internal id. */
		mapleId: PG.column(PG.nullable(PG.text), { name: "maple_id" }),
		checkState: PG.column(PG.brand(PG.text, MigrationCheckState), { name: "check_state" }),
		check: PG.nullable(PG.jsonb(MigrationItemCheck)),
		/** Not before then: it uses data whose history is not in Maple. Set once the agent tried. */
		checkAfter: PG.column(PG.nullable(PG.timestamptzMillis), { name: "check_after" }),
		createdAt,
		updatedAt,
	},
	primaryKey: ["id"],
	indexes: [
		PG.uniqueIndex("migration_items_source_unq", ["migrationId", "tool", "kind", "sourceId"]),
		PG.index("migration_items_org_maple_id_idx", ["orgId", "mapleId"]),
	],
	tenantColumn: "orgId",
})
export type MigrationItemRow = PG.SelectRowOf<typeof MigrationItems>

export const MigrationPullRequests = PG.table("migration_pull_requests", {
	columns: {
		orgId,
		migrationId,
		url: PG.text,
		purpose: PG.brand(PG.text, MigrationPullRequestPurpose),
		state: PG.brand(PG.text, MigrationPullRequestState),
		stateChangedAt: PG.column(PG.timestamptzMillis, { name: "state_changed_at" }),
		title: PG.nullable(PG.text),
		createdAt,
		updatedAt,
	},
	primaryKey: ["migrationId", "url"],
	tenantColumn: "orgId",
})
export type MigrationPullRequestRow = PG.SelectRowOf<typeof MigrationPullRequests>

/** One uploaded part of one day of one signal. Sent again, it replaces itself until it is imported. */
export const MigrationFiles = PG.table("migration_files", {
	columns: {
		orgId,
		migrationId,
		tool: PG.text,
		signal: PG.brand(PG.text, MigrationFileSignal),
		/** UTC day, YYYY-MM-DD. Issues use the day of the upload. */
		day: PG.text,
		part: PG.int4,
		state: PG.brand(PG.text, MigrationFileState),
		objectKey: PG.column(PG.nullable(PG.text), { name: "object_key" }),
		records: PG.int4,
		/** Decompressed size as uploaded. */
		bytes: PG.int4,
		/** The import's place in the file: batches the gateway has accepted. */
		importedBatches: PG.column(PG.int4, { name: "imported_batches", default: 0 }),
		importedRecords: PG.column(PG.int4, { name: "imported_records", default: 0 }),
		/** Left out because Maple has them already, from the service itself or an earlier migration. */
		cutRecords: PG.column(PG.int4, { name: "cut_records", default: 0 }),
		/** Refused by the gateway or left out by the organization's ingest rules. */
		refusedRecords: PG.column(PG.int4, { name: "refused_records", default: 0 }),
		error: PG.nullable(PG.text),
		importedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "imported_at" }),
		createdAt,
		updatedAt,
	},
	primaryKey: ["migrationId", "tool", "signal", "day", "part"],
	indexes: [PG.index("migration_files_migration_state_day_idx", ["migrationId", "state", "day"])],
	tenantColumn: "orgId",
})
export type MigrationFileRow = PG.SelectRowOf<typeof MigrationFiles>

/** What the old tool counts for a day, and what Maple has: the proof that the history is complete. */
export const MigrationDays = PG.table("migration_days", {
	columns: {
		orgId,
		migrationId,
		tool: PG.text,
		signal: PG.brand(PG.text, MigrationFileSignal),
		day: PG.text,
		/** Files the day was uploaded as. Null until the runner has sent all of them. */
		parts: PG.nullable(PG.int4),
		/** The old tool's own count, from its adapter. */
		sourceRecords: PG.column(PG.nullable(PG.int8), { name: "source_records" }),
		/** Rows of this import found in Maple. */
		mapleRecords: PG.column(PG.nullable(PG.int8), { name: "maple_records" }),
		checkedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "checked_at" }),
		updatedAt,
	},
	primaryKey: ["migrationId", "tool", "signal", "day"],
	tenantColumn: "orgId",
})
export type MigrationDayRow = PG.SelectRowOf<typeof MigrationDays>

export const MigrationActivity = PG.table("migration_activity", {
	columns: {
		id: PG.text,
		orgId,
		migrationId,
		at: PG.timestamptzMillis,
		actor: PG.brand(PG.text, MigrationActor),
		tone: PG.brand(PG.text, MigrationActivityTone),
		text: PG.text,
		detail: PG.nullable(PG.text),
	},
	primaryKey: ["id"],
	indexes: [PG.index("migration_activity_migration_at_idx", ["migrationId", "at"])],
	tenantColumn: "orgId",
})
export type MigrationActivityRow = PG.SelectRowOf<typeof MigrationActivity>

/** What the agent ran into, for the next migration. Shown to the customer word for word. */
export const MigrationProblems = PG.table("migration_problems", {
	columns: {
		id: PG.text,
		orgId,
		migrationId,
		at: PG.timestamptzMillis,
		step: PG.brand(PG.text, MigrationStep),
		tool: PG.nullable(PG.text),
		problem: PG.text,
		helped: PG.nullable(PG.text),
		minutes: PG.nullable(PG.int4),
	},
	primaryKey: ["id"],
	indexes: [PG.index("migration_problems_migration_at_idx", ["migrationId", "at"])],
	tenantColumn: "orgId",
})
export type MigrationProblemRow = PG.SelectRowOf<typeof MigrationProblems>
