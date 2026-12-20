import { VcsInstallation, VcsRepoDecodeError, VcsRepoPersistenceError } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Array as Arr, Effect, Schema } from "effect"
import { type DatabaseApi, type DatabaseError } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"

// Postgres caps bind parameters at 65535. Chunk unbounded `in_(...)` filters
// and bulk inserts so a large installation (every repo/commit at once) stays well
// under the limit; the row chunk leaves ample headroom for the widest table.
export const INARRAY_CHUNK_SIZE = 1000
export const INSERT_CHUNK_SIZE = 1000

export const decodeInstallation = Schema.decodeUnknownSync(VcsInstallation)

const toPersistenceError = (error: DatabaseError) => new VcsRepoPersistenceError({ message: error.message })

// A stored row the table codecs reject is a decode failure of that table, not a persistence one.
const toReadError = (table: string) => (error: DatabaseError) =>
	Schema.is(PG.CompiledQueryDecodeError)(error.cause)
		? new VcsRepoDecodeError({ message: error.message, table })
		: toPersistenceError(error)

export const decodeAll = <Row, A>(table: string, rows: ReadonlyArray<Row>, f: (row: Row) => A) =>
	Effect.try({
		try: () => Arr.map(rows, f),
		catch: (err) =>
			new VcsRepoDecodeError({
				message: err instanceof Error ? err.message : "row decode failed",
				table,
			}),
	})

export const decodeOne = <Row, A>(table: string, row: Row, f: (row: Row) => A) =>
	Effect.try({
		try: () => f(row),
		catch: (err) =>
			new VcsRepoDecodeError({
				message: err instanceof Error ? err.message : "row decode failed",
				table,
			}),
	})

export const makeVcsPersistence = (database: DatabaseApi) => ({
	dbExecute: makeDbExecute(database, "VcsRepository", toPersistenceError),
	dbRead: (table: string) => makeDbExecute(database, "VcsRepository", toReadError(table)),
})
export type VcsPersistence = ReturnType<typeof makeVcsPersistence>
