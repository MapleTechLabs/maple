import {
	CHAT_EVENTS_PAGE_LIMIT,
	orgIdFromChatSessionId,
	type ChatTurnTenantEncoded,
} from "@maple/domain/chat-session"
import { Array as Arr, Effect, Record as Rec, Schema } from "effect"

/** What the class reads off its Durable Object state: SQLite, the alarm, and the object's own `waitUntil`. */
export interface ChatSessionState {
	readonly storage: {
		readonly sql: SqlStorage
		setAlarm(scheduledTime: number): Promise<void>
		deleteAlarm(): Promise<void>
		deleteAll(): Promise<void>
	}
	waitUntil(promise: Promise<unknown>): void
}

/** SQLite row shapes. `SqlStorage.exec` requires an index signature on its row type. */
export interface EventRow extends Record<string, SqlStorageValue> {
	readonly seq: number
	readonly created_at: number
	readonly payload: string
}

export interface CursorRow extends Record<string, SqlStorageValue> {
	readonly seq: number | null
}

export interface SessionRow extends Record<string, SqlStorageValue> {
	readonly running: number
	readonly running_since: number | null
	readonly running_message_id: string | null
	readonly running_input: string | null
	readonly running_resumes: number | null
}

export interface CheckpointRow extends Record<string, SqlStorageValue> {
	readonly payload: string
}

export interface HistorySnapshotRow extends Record<string, SqlStorageValue> {
	readonly last_seq: number
	readonly messages: string
}

export interface ColumnRow extends Record<string, SqlStorageValue> {
	readonly name: string
}

/**
 * The schema's migration files, relative to the repo root where alchemy runs. Alchemy embeds them
 * in the bundle at deploy; each activation applies the pending ones before the first call.
 */
export const CHAT_SESSION_MIGRATIONS = "apps/ai/migrations/chat-session"

/** Columns added after the first live objects were created, with their declared types. */
const LATE_SESSION_COLUMNS = {
	running_since: "INTEGER",
	running_message_id: "TEXT",
	running_input: "TEXT",
	running_resumes: "INTEGER",
} as const

/** Max events fetched per SQLite query in `since`, `pumpFrom`, and incremental `history` folds. */
export const EVENTS_PAGE_LIMIT = CHAT_EVENTS_PAGE_LIMIT

/**
 * Cap persisted `history_snapshot` rows well under Cloudflare Durable Object SQLite's 2 MB row limit.
 * When a transcript grows beyond this size, snapshot persistence is skipped and cold starts fall back
 * to paginated event replay from the last valid snapshot.
 */
export const MAX_HISTORY_SNAPSHOT_BYTES = 1_500_000

/**
 * Bring a `session` table that predates the migration files up to the baseline's shape, which
 * `CREATE TABLE IF NOT EXISTS` alone cannot do. A fresh object has no table, so nothing runs.
 */
export const addMissingSessionColumns = (sql: SqlStorage): void => {
	const present = new Set(
		Arr.map(
			sql.exec<ColumnRow>("SELECT name FROM pragma_table_info('session')").toArray(),
			(row) => row.name,
		),
	)
	if (present.size === 0) return
	for (const [column, type] of Rec.toEntries(LATE_SESSION_COLUMNS)) {
		if (!present.has(column)) sql.exec(`ALTER TABLE session ADD COLUMN ${column} ${type}`)
	}
}

/** A promise the session awaits (a stream write, the turn runner, the applier) rejected. */
export class ChatSessionError extends Schema.TaggedError<ChatSessionError>()(
	"@maple/ai/chat/ChatSessionError",
	{
		message: Schema.String,
		cause: Schema.Defect(),
	},
) {}

/** `thunk`'s rejection, or its synchronous throw, as a {@link ChatSessionError}. */
export const attempt = <A>(message: string, thunk: () => Promise<A>): Effect.Effect<A, ChatSessionError> =>
	Effect.tryPromise({ try: thunk, catch: (cause) => new ChatSessionError({ message, cause }) })

/**
 * Whether a turn's tenant is the org its session belongs to. A session id is `<orgId>:<tabId>` and
 * names the object, so a turn under any other org would run that org's tools in this conversation.
 */
export const tenantOwnsSession = (input: {
	readonly sessionId: string
	readonly tenant: ChatTurnTenantEncoded
}): boolean => orgIdFromChatSessionId(input.sessionId) === input.tenant.orgId

/** The part of alchemy's `SqlMigrations` the activation uses; a test applies the files itself. */
export interface ChatSessionSchema<E, R> {
	// @effect-diagnostics-next-line lazyEffect:off -- mirrors alchemy's SqlMigrations method
	readonly apply: () => Effect.Effect<void, E, R>
}
