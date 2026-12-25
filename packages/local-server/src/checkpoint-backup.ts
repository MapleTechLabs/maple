// The chDB half of a checkpoint. `BACKUP ... ASYNC` copies on the engine's own threads, so the
// server keeps answering while a large store is written out.

import { Duration, Effect, Schedule, Schema } from "effect"
import type { Chdb } from "./chdb"

/** The chDB half of a checkpoint backup failed. */
export class CheckpointBackupFailed extends Schema.TaggedError<CheckpointBackupFailed>()(
	"@maple/cli/CheckpointBackupFailed",
	{ message: Schema.String, cause: Schema.Defect() },
) {}

const BackupProgress = Schema.Struct({
	status: Schema.String,
	files: Schema.Number,
	error: Schema.String,
	queryId: Schema.String,
})
type BackupProgress = typeof BackupProgress.Type
const decodeProgress = Schema.decodeUnknownSync(Schema.fromJsonString(BackupProgress))

const RUNNING = "CREATING_BACKUP"
const CREATED = "BACKUP_CREATED"

const messageOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

const failure = (message: string, cause: unknown = message) => new CheckpointBackupFailed({ message, cause })

const engine = <A>(run: () => A): Effect.Effect<A, CheckpointBackupFailed> =>
	Effect.try({ try: run, catch: (cause) => failure(messageOf(cause), cause) })

/** `id` is a validated checkpoint id, safe inside a literal. */
const progressOf = (db: Pick<Chdb, "query">, id: string): BackupProgress =>
	decodeProgress(
		db.query(
			"SELECT toString(status) AS status, num_files AS files, error, query_id AS queryId " +
				`FROM system.backups WHERE id = '${id}'`,
		),
	)

const readProgress = (db: Pick<Chdb, "query">, id: string) => engine(() => progressOf(db, id))

/**
 * The engine first lists the parts of every table, and only then writes files. So a first
 * written file means the list is fixed: rows stored from now on are not in this copy, and
 * parts it holds survive merges and deletes until they are copied.
 */
const partsListed = ({ status, files }: BackupProgress): boolean => status !== RUNNING || files > 0

/**
 * Start the copy, and return once later writes can no longer reach it. Run it with the store
 * quiet. It holds the JS thread, so requests that arrive meanwhile wait in the socket; yielding
 * would answer them 503, and an exporter that does not retry would lose them.
 */
export const startCheckpointBackup = (
	db: Pick<Chdb, "query" | "exec">,
	id: string,
): Effect.Effect<void, CheckpointBackupFailed> =>
	engine(() => {
		db.exec(
			`BACKUP DATABASE default TO Disk('default', 'backups/snapshots/${id}/backup') SETTINGS id = '${id}' ASYNC`,
		)
		while (!partsListed(progressOf(db, id))) Bun.sleepSync(2)
	})

/** Wait for the copy to end. Fails with the engine's error, or once `abandoned` says nobody wants it. */
export const awaitCheckpointBackup = (
	db: Pick<Chdb, "query">,
	id: string,
	abandoned: () => boolean,
): Effect.Effect<void, CheckpointBackupFailed> =>
	readProgress(db, id).pipe(
		Effect.filterOrFail(
			({ status }) => status !== RUNNING || !abandoned(),
			() => failure("the checkpoint command stopped waiting"),
		),
		Effect.repeat({
			until: ({ status }) => status !== RUNNING,
			schedule: Schedule.spaced(Duration.millis(100)),
		}),
		Effect.filterOrFail(
			({ status }) => status === CREATED,
			({ status, error }) => failure(error === "" ? `backup ended as ${status}` : error),
		),
		Effect.asVoid,
	)

/** Stop the copy and wait until the engine has let go of it. A copy that already ended is left alone. */
export const cancelCheckpointBackup = (db: Pick<Chdb, "query" | "exec">, id: string): Effect.Effect<void> =>
	readProgress(db, id).pipe(
		Effect.tap(({ status, queryId }) =>
			status === RUNNING
				? engine(() => db.exec(`KILL QUERY WHERE query_id = '${queryId}' ASYNC`))
				: Effect.void,
		),
		Effect.andThen(
			readProgress(db, id).pipe(
				Effect.repeat({
					until: ({ status }) => status !== RUNNING,
					schedule: Schedule.spaced(Duration.millis(20)),
				}),
			),
		),
		Effect.ignore,
	)
