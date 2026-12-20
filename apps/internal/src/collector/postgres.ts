/**
 * Read-only SQL against Maple's Postgres, through the Hyperdrive binding's connection string.
 * Every statement runs in its own READ ONLY transaction on one connection per cron fire, with a
 * server-side statement timeout and a client-side one in case the connection itself stalls.
 */
import { makePgConnectionScope } from "@maple/backend/platform/pg-connection-scope"
import { Context, type Duration, Effect, Layer, Schema } from "effect"

export class PgQueryError extends Schema.TaggedError<PgQueryError>()("@maple/internal/PgQueryError", {
	message: Schema.String,
}) {}

/** `SET LOCAL` lasts only for the transaction it runs in, so it never leaks to the pool. */
const STATEMENT_TIMEOUT_SQL = "SET LOCAL statement_timeout = '30s'"
/** A little over the server's limit, so the server's own cancel normally wins. */
export const PG_QUERY_TIMEOUT: Duration.Input = "35 seconds"

export type PgParam = string | number

export interface PgReaderApi {
	readonly query: (
		sql: string,
		params: ReadonlyArray<PgParam>,
	) => Effect.Effect<ReadonlyArray<Record<string, unknown>>, PgQueryError>
}

export class PgReader extends Context.Service<PgReader, PgReaderApi>()("@maple/internal/PgReader") {}

/** A `PgReader` over one connection scope, released when the layer's scope closes. */
export const pgReaderLayer = (
	connectionString: string,
	/** The client spans' target (`db.namespace`, `server.address`), from the Hyperdrive binding. */
	target: Record<string, string | number> = {},
	queryTimeout: Duration.Input = PG_QUERY_TIMEOUT,
): Layer.Layer<PgReader> =>
	Layer.effect(
		PgReader,
		Effect.acquireRelease(
			Effect.sync(() =>
				makePgConnectionScope(connectionString, { ...target, "maple.internal.reader": "collector" }),
			),
			(scope) => scope.close,
		).pipe(
			Effect.map((scope) =>
				PgReader.of({
					query: (sql, params) =>
						scope
							.run((db) =>
								db.transaction(
									db
										.query({ sql: STATEMENT_TIMEOUT_SQL, parameters: [] })
										.pipe(Effect.andThen(db.query({ sql, parameters: params }))),
									{ accessMode: "read only" },
								),
							)
							.pipe(
								Effect.mapError((error) => new PgQueryError({ message: error.message })),
								Effect.timeoutOrElse({
									duration: queryTimeout,
									orElse: () =>
										Effect.fail(
											new PgQueryError({
												message: "Postgres did not answer before the query timeout",
											}),
										),
								}),
							),
				}),
			),
		),
	)
