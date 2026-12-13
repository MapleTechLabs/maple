// A real ClickHouse engine (chDB with Maple's local schema) for the query-engine oracle laws.
// libchdb loads through `bun:ffi`, so it runs as a spawned bun process
// (`packages/local-server/test/fixtures/chdb-sql-server.ts`) and the laws send it SQL over HTTP.
import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
	Array as Arr,
	Config,
	Context,
	DateTime,
	Duration,
	Effect,
	Layer,
	Number,
	Option,
	Order,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import type { OrgId } from "@maple/domain"
import { baselineWarehouseCapabilities } from "../capabilities"
import { compiledQueryOf, normalizeSqlForClickHouseClient, WarehouseDriverError } from "../execution"
import type { QueryEngineWarehouse, QueryTenant } from "./ports"

const SERVER = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"../../../local-server/test/fixtures/chdb-sql-server.ts",
)

const EngineEnv = Config.all({
	library: Config.option(Config.NonEmptyString("MAPLE_LIBCHDB")),
	required: Config.option(Config.String("MAPLE_REQUIRE_LIBCHDB")),
})
const engineEnv = Effect.runSync(
	EngineEnv.pipe(
		Effect.orElseSucceed(() => ({ library: Option.none<string>(), required: Option.none<string>() })),
	),
)

/** CI's chDB job sets MAPLE_REQUIRE_LIBCHDB=1, so a missing library fails instead of skipping. */
export const chdbEnabled: boolean =
	Option.contains(engineEnv.required, "1") ||
	((Option.exists(engineEnv.library, existsSync) ||
		existsSync(join(homedir(), ".maple", "bin", "libchdb.so")) ||
		existsSync(join(homedir(), ".maple", "bin", "libchdb.dylib"))) &&
		spawnSync("bun", ["--version"], { encoding: "utf8" }).status === 0)

export class ChdbError extends Schema.TaggedError<ChdbError>()("@maple/query-engine/ChdbError", {
	message: Schema.String,
}) {}

const decodeReady = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ port: Schema.Number })))
const decodeRow = Schema.decodeUnknownEffect(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)

const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null

/** Send a signal and wait up to `within` for the exit; succeeds with whether the child exited. */
const signalAndWait = (child: ChildProcess, signal: NodeJS.Signals, within: Duration.Input) =>
	exited(child)
		? Effect.succeed(true)
		: Effect.callback<boolean>((resume) => {
				child.once("exit", () => resume(Effect.succeed(true)))
				child.kill(signal)
			}).pipe(Effect.timeoutOrElse({ duration: within, orElse: () => Effect.succeed(exited(child)) }))

/** SIGTERM (the fixture closes chDB first), SIGKILL after five seconds; whether the child is gone. */
const stopChild = (child: ChildProcess) =>
	Effect.flatMap(signalAndWait(child, "SIGTERM", "5 seconds"), (gone) =>
		gone ? Effect.succeed(true) : signalAndWait(child, "SIGKILL", "2 seconds"),
	)

/** The store's directory and its process; release waits for the exit, then removes the directory. */
const spawnStore = Effect.acquireRelease(
	Effect.sync(() => {
		const root = mkdtempSync(join(tmpdir(), "maple-query-oracle-"))
		const child = spawn("bun", [SERVER, join(root, "data")], { stdio: ["ignore", "pipe", "pipe"] })
		return { root, child }
	}),
	({ root, child }) =>
		// A child that outlived SIGKILL may still hold the store, so leave the directory to the OS.
		Effect.flatMap(stopChild(child), (gone) =>
			gone ? Effect.sync(() => rmSync(root, { recursive: true, force: true })) : Effect.void,
		),
)

/** The port the child prints once its server listens, or why it never did. */
const readyPort = (child: ChildProcess) =>
	Effect.callback<number, ChdbError>((resume) => {
		let out = ""
		let err = ""
		const fail = (message: string) => resume(Effect.fail(new ChdbError({ message })))
		child.stdout?.on("data", (chunk: Buffer) => {
			out = `${out}${chunk.toString("utf8")}`
			const line = /^CHDB (.+)$/m.exec(out)?.[1]
			const ready = line === undefined ? Option.none() : decodeReady(line)
			if (Option.isSome(ready)) resume(Effect.succeed(ready.value.port))
		})
		child.stderr?.on("data", (chunk: Buffer) => {
			err = `${err}${chunk.toString("utf8")}`
		})
		child.once("error", (cause) => fail(`could not start bun: ${String(cause)}`))
		child.once("exit", (code) =>
			fail(`the chDB server exited with ${String(code)}: ${Str.slice(0, 2_000)(err)}`),
		)
		if (exited(child)) fail(`the chDB server exited with ${String(child.exitCode)} before it was watched`)
	})

// Cleanup is registered before the wait, so a child that dies before `CHDB` still loses its store.
const start = Effect.flatMap(spawnStore, ({ child }) => Effect.map(readyPort(child), (port) => ({ port })))

export interface ChdbEngineApi {
	/** One statement run for its effect (an INSERT). */
	readonly exec: (sql: string) => Effect.Effect<void, ChdbError>
	/** One SELECT, its JSONEachRow rows. */
	readonly query: (
		sql: string,
	) => Effect.Effect<ReadonlyArray<Record<string, unknown>>, WarehouseDriverError>
	/** A number no earlier call returned: fresh org ids per history, so histories never share rows. */
	readonly fresh: () => number
	/** Empty every table. Histories never share rows, so this only keeps inserts fast. */
	readonly reset: Effect.Effect<void, ChdbError | WarehouseDriverError>
}

/** One chDB store for every law in a block; each history writes under its own fresh org ids. */
export class ChdbEngine extends Context.Service<ChdbEngine, ChdbEngineApi>()(
	"@maple/query-engine/ChdbEngine",
) {}

/** Start a chDB store as its own process; closing the scope stops it and removes its data. */
export const makeChdbEngine = Effect.gen(function* () {
	const { port } = yield* start
	const http = yield* HttpClient.HttpClient
	const send = (route: "exec" | "query", sql: string) =>
		http
			.execute(
				HttpClientRequest.post(`http://127.0.0.1:${port}/${route}`).pipe(
					HttpClientRequest.bodyText(sql, "text/plain"),
				),
			)
			.pipe(
				Effect.flatMap((response) =>
					Effect.map(response.text, (body) => ({ status: response.status, body })),
				),
			)
	let counter = 0
	const engine: ChdbEngineApi = {
		exec: (sql) =>
			send("exec", sql).pipe(
				Effect.mapError((cause) => new ChdbError({ message: String(cause) })),
				Effect.flatMap(({ status, body }) =>
					status >= 400
						? Effect.fail(new ChdbError({ message: Str.slice(0, 2_000)(body) }))
						: Effect.void,
				),
			),
		query: (sql) =>
			send("query", normalizeSqlForClickHouseClient(sql)).pipe(
				Effect.mapError(
					(cause) =>
						new WarehouseDriverError({
							reason: "transport",
							message: `the chDB server did not answer: ${String(cause)}`,
						}),
				),
				Effect.flatMap(({ status, body }) =>
					status >= 400
						? Effect.fail(
								new WarehouseDriverError({ reason: "server", status: 400, message: body }),
							)
						: Effect.forEach(
								Arr.filter(Str.split("\n")(body), (line) => Str.trim(line) !== ""),
								(line) => decodeRow(line),
							).pipe(
								Effect.mapError(
									(cause) =>
										new WarehouseDriverError({
											reason: "protocol",
											message: "the chDB server answered a row that is not JSON",
											cause,
										}),
								),
							),
				),
			),
		fresh: () => {
			counter = Number.increment(counter)
			return counter
		},
		reset: Effect.suspend(() =>
			engine
				.query(
					"SELECT name FROM system.tables WHERE database = currentDatabase() AND engine LIKE '%MergeTree%'",
				)
				.pipe(
					Effect.flatMap((rows) =>
						engine.exec(
							Arr.join(
								Arr.map(rows, (row) => `TRUNCATE TABLE ${String(row.name)}`),
								";\n",
							),
						),
					),
				),
		),
	}
	return ChdbEngine.of(engine)
})

export const chdbEngineLayer = Layer.effect(ChdbEngine, makeChdbEngine).pipe(
	Layer.provide(FetchHttpClient.layer),
)

/** One statement the query engine sent, with the tenant it was sent for. */
export interface SentStatement {
	readonly orgId: OrgId
	readonly sql: string
}

/**
 * The query engine's warehouse port on chDB. Every statement passes through `rewrite` (identity,
 * except where a test plants a broken compile) and is recorded into `sent` as it was sent.
 */
export const chdbWarehouse = (
	engine: ChdbEngineApi,
	sent: Array<SentStatement>,
	rewrite: (sql: string) => string = (sql) => sql,
): QueryEngineWarehouse => {
	const run = (tenant: QueryTenant, compiled: string) => {
		const sql = rewrite(compiled)
		sent.push({ orgId: tenant.orgId, sql })
		return engine.query(sql)
	}
	return {
		rawSqlQuery: (tenant, sql) => run(tenant, sql).pipe(Effect.orDie),
		compiledQuery: (tenant, compiled) =>
			run(tenant, compiledQueryOf(compiled).sql).pipe(
				Effect.flatMap((rows) => compiledQueryOf(compiled).decodeRows(rows)),
				Effect.orDie,
			),
		compiledQueryWithCapabilities: (tenant, compile) =>
			compile(baselineWarehouseCapabilities()).pipe(
				Effect.flatMap((compiled) =>
					run(tenant, compiledQueryOf(compiled).sql).pipe(
						Effect.flatMap((rows) => compiledQueryOf(compiled).decodeRows(rows)),
					),
				),
				Effect.orDie,
			),
	}
}

/** `YYYY-MM-DD HH:MM:SS` in UTC, the request and column format. */
export const chDateTime = (ms: number): string =>
	Str.slice(0, 19)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))

/** `YYYY-MM-DD HH:MM:SS.mmm` in UTC, for DateTime64 columns. */
export const chDateTime64 = (ms: number): string =>
	Str.slice(0, 23)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))

export const quote = (value: string): string =>
	`'${Str.replace(/'/g, "\\'")(Str.replace(/\\/g, "\\\\")(value))}'`

export const mapOf = (entries: Readonly<Record<string, string>>): string =>
	`map(${Arr.join(
		Arr.flatMap(Rec.toEntries(entries), ([k, v]) => [quote(k), quote(v)]),
		", ",
	)})`

/** What one execution answered: the result as its JSON encoding, or the error, as data. */
export type Answer<A = Schema.Json> = { readonly result: A } | { readonly error: string }

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

const isJsonArray = Schema.is(Schema.Array(Schema.Json))
const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Json))

/** JSON text of a JSON value, the sort key of `canonical`. */
export const jsonText = (value: Schema.Json): string => encodeJson(value)

/** Arrays sorted by content: row order among ties is the engine's choice, not the data's. */
export const canonical = (value: Schema.Json): Schema.Json => {
	if (isJsonArray(value)) {
		return Arr.map(
			Arr.sort(
				Arr.map(value, (item): readonly [string, Schema.Json] => {
					const inner = canonical(item)
					return [jsonText(inner), inner]
				}),
				Order.mapInput(Order.String, ([key]: readonly [string, Schema.Json]) => key),
			),
			([, item]) => item,
		)
	}
	return isJsonObject(value) ? Rec.map(value, canonical) : value
}
