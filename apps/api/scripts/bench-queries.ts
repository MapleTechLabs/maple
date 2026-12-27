#!/usr/bin/env bun
// Maple owns trace mining, its query catalog and runs against Tinybird. Every other command is the
// published builder CLI's.
import { dirname, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
	Number as Num,
	Clock,
	Config,
	Console,
	Context,
	DateTime,
	Effect,
	FileSystem,
	Layer,
	Option,
	Redacted,
	Schema,
} from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { OrgId } from "@maple/domain"
import { CH, formatWarehouseDateTime } from "@maple/query-engine"
import * as Integrations from "@maple/query-engine-integrations"
import * as Bench from "@maple/query-engine/benchmark"
import { collectWarehouseQueryCatalog } from "./query-bench/catalog"
import {
	makeTinybirdTransport,
	tinybirdSettings,
	type TinybirdTarget,
} from "./query-bench/tinybird-transport"
import { runCli } from "@maple-dev/effect-orm/benchmark/cli"

class MissingConfigError extends Schema.TaggedError<MissingConfigError>()(
	"@maple/api/scripts/bench-queries/MissingConfigError",
	{
		what: Schema.String,
		message: Schema.String,
	},
) {}

class HttpRequestError extends Schema.TaggedError<HttpRequestError>()(
	"@maple/api/scripts/bench-queries/HttpRequestError",
	{
		url: Schema.String,
		message: Schema.String,
	},
) {}

class UpstreamStatusError extends Schema.TaggedError<UpstreamStatusError>()(
	"@maple/api/scripts/bench-queries/UpstreamStatusError",
	{
		source: Schema.String,
		status: Schema.Number,
		message: Schema.String,
	},
) {}

class BenchFileError extends Schema.TaggedError<BenchFileError>()(
	"@maple/api/scripts/bench-queries/BenchFileError",
	{
		path: Schema.String,
		op: Schema.String,
		message: Schema.String,
	},
) {}

class InvalidDurationError extends Schema.TaggedError<InvalidDurationError>()(
	"@maple/api/scripts/bench-queries/InvalidDurationError",
	{
		input: Schema.String,
		message: Schema.String,
	},
) {}

// Internal data shapes (typed JSON; not branded — local dev tool)

interface Sample {
	readonly fingerprint: string
	readonly context: string
	readonly profile: string
	readonly sampleSql: string
	readonly sampleCount: number
	readonly p50DurationMs: number
	readonly p95DurationMs: number
	readonly p99DurationMs: number
	readonly maxDurationMs: number
}

interface FetchOutput {
	readonly fetchedAt: string
	readonly source: string
	readonly criteria: {
		readonly orgId: string
		readonly startTime: string
		readonly endTime: string
		readonly contextFilter?: string | undefined
		readonly profileFilter?: string | undefined
		readonly topN: number
	}
	readonly samples: ReadonlyArray<Sample>
}

interface TinybirdConfig {
	readonly host: string
	readonly token: Redacted.Redacted
	readonly internalOrgId: string
}

interface BenchConfigValues {
	readonly tinybird: Option.Option<TinybirdConfig>
}

const stripTrailingSlash = (s: string) => s.replace(/\/+$/, "")

export class BenchConfig extends Context.Service<BenchConfig, BenchConfigValues>()("bench/BenchConfig", {
	make: Effect.gen(function* () {
		const tbHost = yield* Config.option(Config.String("TINYBIRD_HOST"))
		const tbToken = yield* Config.option(Config.Redacted("TINYBIRD_TOKEN"))
		const internalOrgId = yield* Config.String("MAPLE_INTERNAL_ORG_ID").pipe(
			Config.withDefault("internal"),
		)

		const tinybird = Option.zipWith(tbHost, tbToken, (host, token) => ({
			host: stripTrailingSlash(host),
			token,
			internalOrgId,
		}))

		return { tinybird } satisfies BenchConfigValues
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}

// Tinybird client — source for mining db.query.text spans

interface TinybirdApi {
	readonly query: (
		sql: string,
	) => Effect.Effect<
		ReadonlyArray<Record<string, unknown>>,
		HttpRequestError | UpstreamStatusError | MissingConfigError
	>
	readonly host: Effect.Effect<string, MissingConfigError>
	readonly target: Effect.Effect<TinybirdTarget, MissingConfigError>
	readonly internalOrgId: Effect.Effect<string, MissingConfigError>
}

export class Tinybird extends Context.Service<Tinybird, TinybirdApi>()("bench/Tinybird", {
	make: Effect.gen(function* () {
		const { tinybird } = yield* BenchConfig
		const httpClient = yield* HttpClient.HttpClient

		const requireConfig: Effect.Effect<TinybirdConfig, MissingConfigError> = Effect.fromOption(
			tinybird,
			() =>
				new MissingConfigError({
					what: "TINYBIRD_HOST/TINYBIRD_TOKEN",
					message:
						"TINYBIRD_HOST and TINYBIRD_TOKEN are required to mine production traces and to run " +
						"with --target tinybird.",
				}),
		)

		const query = Effect.fn("Tinybird.query")(function* (sql: string) {
			const cfg = yield* requireConfig
			const url = `${cfg.host}/v0/sql?q=${encodeURIComponent(sql)}`
			const request = HttpClientRequest.get(url, {
				headers: { Authorization: `Bearer ${Redacted.value(cfg.token)}` },
			})
			const response = yield* httpClient
				.execute(request)
				.pipe(
					Effect.mapError(
						(cause) => new HttpRequestError({ url: cfg.host, message: String(cause) }),
					),
				)
			const text = yield* response.text.pipe(
				Effect.mapError((cause) => new HttpRequestError({ url: cfg.host, message: String(cause) })),
			)
			if (response.status < 200 || response.status >= 300) {
				return yield* new UpstreamStatusError({
					source: "Tinybird",
					status: response.status,
					message: text.slice(0, 500),
				})
			}
			const parsed = yield* decodeJson(text, Schema.Struct({ data: Schema.Array(JsonRow) })).pipe(
				Effect.mapError((cause) => new HttpRequestError({ url: cfg.host, message: cause.message })),
			)
			return parsed.data
		})

		return {
			query,
			host: requireConfig.pipe(Effect.map((c) => c.host)),
			target: requireConfig,
			internalOrgId: requireConfig.pipe(Effect.map((c) => c.internalOrgId)),
		} satisfies TinybirdApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(BenchConfig.layer))
}

const decodeJson = <A>(text: string, schema: Schema.Decoder<A>) =>
	Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(text).pipe(
		Effect.flatMap(Schema.decodeUnknownEffect(schema)),
		Effect.mapError((cause) => new Bench.BenchmarkError({ message: String(cause) })),
	)

const JsonRow = Schema.Record(Schema.String, Schema.Unknown)
const encodePrettyJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))
const writeJsonFile = (path: string, value: unknown) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem
		const text = yield* encodePrettyJson(value).pipe(
			Effect.mapError((cause) => new BenchFileError({ path, op: "encode", message: String(cause) })),
		)
		yield* fs
			.makeDirectory(dirname(resolve(path)), { recursive: true })
			.pipe(
				Effect.mapError((cause) => new BenchFileError({ path, op: "mkdir", message: String(cause) })),
			)
		yield* fs
			.writeFileString(path, text)
			.pipe(
				Effect.mapError((cause) => new BenchFileError({ path, op: "write", message: String(cause) })),
			)
	})

const parseRelativeDuration = (input: string): Effect.Effect<number, InvalidDurationError> => {
	const match = /^(\d+)\s*(s|m|h|d)$/i.exec(input.trim())
	if (!match) {
		return Effect.fail(
			new InvalidDurationError({
				input,
				message: `Expected NNs / NNm / NNh / NNd (e.g. 24h, 7d), got "${input}".`,
			}),
		)
	}
	const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[(match[2] ?? "").toLowerCase()]!
	return Effect.succeed(Num.multiply(Number(match[1]), unit))
}

const formatMs = (ms: number | null | undefined): string => {
	if (ms == null || Number.isNaN(ms)) return "—"
	if (ms < 1) return `${ms.toFixed(2)}ms`
	if (ms < 1000) return `${Num.round(ms, 0)}ms`
	if (ms < 60_000) return `${Num.divideUnsafe(ms, 1000).toFixed(2)}s`
	return `${Math.floor(Num.divideUnsafe(ms, 60_000))}m${Num.round(Num.divideUnsafe(Num.remainder(ms, 60_000), 1000), 0)}s`
}

const formatRows = (n: number | null | undefined): string => {
	if (n == null || Number.isNaN(n)) return "—"
	if (n < 1_000) return String(n)
	if (n < 1_000_000) return `${Num.divideUnsafe(n, 1_000).toFixed(1)}K`
	if (n < 1_000_000_000) return `${Num.divideUnsafe(n, 1_000_000).toFixed(1)}M`
	return `${Num.divideUnsafe(n, 1_000_000_000).toFixed(2)}B`
}

const truncate = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, Num.decrement(n))}…`)

interface Column {
	readonly header: string
	readonly width: number
	readonly align?: "right"
}

const renderTable = (
	title: string,
	columns: ReadonlyArray<Column>,
	rows: ReadonlyArray<ReadonlyArray<string>>,
): string => {
	const pad = (value: string, col: Column) => {
		const t = truncate(value, col.width)
		return col.align === "right" ? t.padStart(col.width) : t.padEnd(col.width)
	}
	const innerWidth = Num.sum(
		columns.reduce((sum, c) => Num.sum(sum, c.width), 0),
		Num.multiply(Num.decrement(columns.length), 3),
	)
	const border = "─".repeat(Num.sum(innerWidth, 2))
	const titleLine = ` ${title} `
	const titleBorderRight = "─".repeat(
		Num.ReducerMax.combine(0, Num.subtract(Num.subtract(Num.sum(innerWidth, 2), titleLine.length), 2)),
	)
	const lines: string[] = []
	lines.push(`┌─${titleLine}${titleBorderRight}┐`)
	lines.push(`│ ${columns.map((c) => pad(c.header, c)).join(" │ ")} │`)
	lines.push(`├${border}┤`)
	for (const row of rows)
		lines.push(
			`│ ${row
				.map((v, i) => {
					const column = columns[i]
					return column === undefined ? v : pad(v, column)
				})
				.join(" │ ")} │`,
		)
	lines.push(`└${border}┘`)
	return lines.join("\n")
}

const artifactDirectory = fileURLToPath(new URL(".bench/", import.meta.url))
const defaultOutput = (name: string) => resolve(artifactDirectory, `${name}-${timestampSlug()}.json`)

const timestampSlug = () => DateTime.formatIso(DateTime.nowUnsafe()).replace(/[:.]/g, "-")

interface FetchConfig {
	readonly context: Option.Option<string>
	readonly profile: Option.Option<string>
	readonly since: string
	readonly top: number
	readonly out: Option.Option<string>
	readonly org: Option.Option<string>
}

const fetchHandler = Effect.fn("bench.fetch")(function* (config: FetchConfig) {
	const tinybird = yield* Tinybird
	const sinceMs = yield* parseRelativeDuration(config.since)
	const nowMs = yield* Clock.currentTimeMillis
	const startTime = formatWarehouseDateTime(Num.subtract(nowMs, sinceMs))
	const endTime = formatWarehouseDateTime(nowMs)
	const topN = config.top
	const orgId = yield* Option.match(config.org, {
		onNone: () => tinybird.internalOrgId,
		onSome: (o) => Effect.succeed(o),
	}).pipe(Effect.flatMap(Schema.decodeUnknownEffect(OrgId)))
	const host = yield* tinybird.host

	const compiled = yield* CH.compile(
		Integrations.dbStatementSamplesQuery({
			contextFilter: Option.getOrUndefined(config.context),
			profileFilter: Option.getOrUndefined(config.profile),
			limit: topN,
		}),
		{ orgId, startTime, endTime },
	)

	yield* Console.log(`Mining db.query.text spans from ${host}`)
	yield* Console.log(`  org: ${orgId}   window: ${startTime} → ${endTime} (${config.since})   top: ${topN}`)

	const rows = yield* tinybird.query(compiled.sql)
	const samples: ReadonlyArray<Sample> = yield* compiled.decodeRows(rows)

	if (samples.length === 0) {
		yield* Console.log("No samples found. Widen --since or drop filters.")
		return
	}

	const outputPath = Option.getOrElse(config.out, () => defaultOutput("queries"))
	const output: FetchOutput = {
		fetchedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
		source: host,
		criteria: {
			orgId,
			startTime,
			endTime,
			contextFilter: Option.getOrUndefined(config.context),
			profileFilter: Option.getOrUndefined(config.profile),
			topN,
		},
		samples,
	}
	yield* writeJsonFile(outputPath, output)

	yield* Console.log(
		renderTable(
			`Top ${samples.length} queries by p95 duration`,
			[
				{ header: "context", width: 28 },
				{ header: "profile", width: 12 },
				{ header: "fingerprint", width: 16 },
				{ header: "count", width: 8, align: "right" },
				{ header: "p50", width: 8, align: "right" },
				{ header: "p95", width: 8, align: "right" },
				{ header: "p99", width: 8, align: "right" },
			],
			samples.map((s) => [
				s.context || "—",
				s.profile || "—",
				s.fingerprint,
				formatRows(s.sampleCount),
				formatMs(s.p50DurationMs),
				formatMs(s.p95DurationMs),
				formatMs(s.p99DurationMs),
			]),
		),
	)
	yield* Console.log(`\nWrote ${outputPath}`)
})

const filterSuite = (suite: Bench.Suite, match: Option.Option<string>) =>
	Bench.validateSuite({
		...suite,
		samples: Option.isSome(match)
			? suite.samples.filter((sample) =>
					`${Bench.sampleId(sample)} ${sample.context}`
						.toLowerCase()
						.includes(match.value.toLowerCase()),
				)
			: suite.samples,
	})

// `validateSuite` declares its samples with `| undefined` keys; `sampleId` takes the exact `Sample`.
type ValidatedSample = Effect.Success<ReturnType<typeof filterSuite>>["samples"][number]
const exactSample = ({ id, inputs, results, ...rest }: ValidatedSample): Bench.Sample => ({
	...rest,
	...(id !== undefined && { id }),
	...(inputs !== undefined && { inputs }),
	...(results !== undefined && { results }),
})

/** A suite module's default export, compiled. */
const importSuite = (path: string) =>
	Effect.tryPromise({
		try: () =>
			import(pathToFileURL(resolve(path)).href).then((module: { default: unknown }) => module.default),
		catch: (cause) => new BenchFileError({ path, op: "import suite", message: String(cause) }),
	}).pipe(
		// @effect-diagnostics-next-line flatMapConditionalToFilterOrFail:off -- the branch also maps the suite's own error
		Effect.flatMap((value) =>
			Effect.isEffect(value)
				? // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- a suite module's default export, checked by isEffect
					(value as Effect.Effect<unknown, unknown>).pipe(
						Effect.mapError(
							(cause) =>
								new BenchFileError({ path, op: "compile suite", message: String(cause) }),
						),
					)
				: Effect.succeed(value),
		),
		Effect.flatMap(Schema.decodeUnknownEffect(Bench.Suite)),
	)

const readSuiteFile = Effect.fn("bench.readSuiteFile")(function* (path: string) {
	const fs = yield* FileSystem.FileSystem
	const text = yield* fs
		.readFileString(path)
		.pipe(Effect.mapError((cause) => new BenchFileError({ path, op: "read", message: String(cause) })))
	return yield* decodeJson(text, Bench.Suite)
})

const catalogHandler = Effect.fn("bench.catalog")(function* (config: {
	readonly match: Option.Option<string>
	readonly suite: Option.Option<string>
	readonly out: Option.Option<string>
}) {
	const suite = yield* Option.match(config.suite, {
		onSome: importSuite,
		onNone: () => collectWarehouseQueryCatalog.pipe(Effect.flatMap(Bench.suiteFromCatalog)),
	})
	const selected = yield* filterSuite(suite, config.match)
	const path = Option.getOrElse(config.out, () => defaultOutput("catalog"))
	yield* writeJsonFile(path, selected)
	yield* Console.log(selected.samples.map((sample) => Bench.sampleId(exactSample(sample))).join("\n"))
	yield* Console.log(`\nWrote ${selected.samples.length} cases to ${path}`)
	if (Option.isNone(config.suite))
		yield* Console.log(
			"Catalog fixtures use org_sql_catalog and synthetic dates/filters. Use --suite for a representative tenant and fixed window.",
		)
})

const fetchCommand = Command.make(
	"fetch",
	{
		context: Flag.String("context").pipe(
			Flag.withDescription("Filter by query.context label"),
			Flag.optional,
		),
		profile: Flag.String("profile").pipe(Flag.withDescription("Filter by query.profile"), Flag.optional),
		since: Flag.String("since").pipe(
			Flag.withDescription("Look-back window, e.g. 24h or 7d"),
			Flag.withDefault("24h"),
		),
		top: Flag.Int("top").pipe(
			Flag.withDescription("Number of fingerprints to keep"),
			Flag.withDefault(20),
		),
		out: Flag.String("out").pipe(Flag.withDescription("Output JSON path"), Flag.optional),
		org: Flag.String("org").pipe(Flag.withDescription("Source org (default: internal)"), Flag.optional),
	},
	fetchHandler,
).pipe(Command.withDescription("Mine recent db.query.text spans from production traces into a JSON file"))

const matchFlag = Flag.String("match").pipe(
	Flag.withDescription("Case ID/context substring filter"),
	Flag.optional,
)
const outFlag = Flag.String("out").pipe(Flag.withDescription("Output JSON path"), Flag.optional)
const catalogCommand = Command.make(
	"catalog",
	{
		match: matchFlag,
		out: outFlag,
		suite: Flag.String("suite").pipe(
			Flag.withDescription("TS module exporting a benchmark suite (default export)"),
			Flag.optional,
		),
	},
	catalogHandler,
).pipe(
	Command.withDescription("Compile real catalog fixtures or a custom TypeScript suite without a warehouse"),
)

const TINYBIRD = "tinybird"

const formatMean = (value: number | null, format: (value: number) => string) =>
	value === null ? "—" : format(value)

const formatBytes = (bytes: number) => `${Num.divideUnsafe(bytes, 1_000_000).toFixed(1)} MB`

const runTinybirdHandler = Effect.fn("bench.runTinybird")(function* (config: {
	readonly file: string
	readonly target: typeof TINYBIRD
	readonly runs: number
	readonly warmup: number
	readonly timeout: number
	readonly threads: Option.Option<number>
	readonly dataset: Option.Option<string>
	readonly match: Option.Option<string>
	readonly verifyResults: boolean
	readonly out: Option.Option<string>
}) {
	const tinybird = yield* Tinybird
	const target = yield* tinybird.target
	const loaded = yield* config.file.endsWith(".json")
		? readSuiteFile(config.file)
		: importSuite(config.file)
	const suite = yield* filterSuite(loaded, config.match)
	const settings = tinybirdSettings({
		timeoutSeconds: config.timeout,
		...Option.match(config.threads, { onNone: () => undefined, onSome: (threads) => ({ threads }) }),
	})
	const transport = yield* makeTinybirdTransport(target, {
		timeoutSeconds: config.timeout,
		verifyResults: config.verifyResults,
	})
	const { results, warnings } = yield* Bench.runSuite(
		transport,
		{ source: suite.source, samples: suite.samples.map(exactSample) },
		{ runs: config.runs, warmup: config.warmup, settings, verifyResults: config.verifyResults },
		(event) => Console.error(event.message),
	)
	const ranAt = yield* DateTime.now
	const output = {
		version: 1,
		ranAt: DateTime.formatIso(ranAt),
		target: target.host,
		database: TINYBIRD,
		// Tinybird restricts the server's own version and database functions.
		serverVersion: TINYBIRD,
		dataset: Option.getOrElse(config.dataset, () => suite.dataset ?? "unspecified"),
		sourceFile: resolve(config.file),
		source: suite.source,
		runsPerQuery: config.runs,
		warmupRuns: config.warmup,
		settings,
		verifyResults: config.verifyResults,
		resultOrder: "unordered",
		warnings,
		results,
	}
	const path = Option.getOrElse(config.out, () => defaultOutput("run"))
	yield* writeJsonFile(path, output)
	yield* Console.log(
		renderTable(
			`${results.length} cases on Tinybird, ${config.runs} runs each`,
			[
				{ header: "case", width: 48 },
				{ header: "p50 wall", width: 9, align: "right" },
				{ header: "p95 wall", width: 9, align: "right" },
				{ header: "server", width: 9, align: "right" },
				{ header: "read rows", width: 9, align: "right" },
				{ header: "read bytes", width: 12, align: "right" },
			],
			results.map(({ id, error, aggregates }) => [
				error === undefined ? id : `FAILED ${id}`,
				formatMs(aggregates.p50WallMs),
				formatMs(aggregates.p95WallMs),
				formatMs(aggregates.meanServerMs),
				formatRows(aggregates.meanReadRows),
				formatMean(aggregates.meanReadBytes, formatBytes),
			]),
		),
	)
	yield* Effect.forEach(warnings, (warning) => Console.log(`! ${warning}`), { discard: true })
	yield* Console.log(`\nWrote ${path}`)
	const failures = results.filter((result) => result.error !== undefined)
	if (failures.length > 0)
		return yield* new Bench.BenchmarkError({ message: `${failures.length} cases failed.` })
})

const runCommand = Command.make(
	"run",
	{
		file: Argument.String("suite").pipe(Argument.withDescription("A suite: .ts module or .json file")),
		target: Flag.Literals("target", [TINYBIRD]).pipe(
			Flag.withDescription("Without it, `run` measures CLICKHOUSE_URL"),
		),
		// Fewer than the ClickHouse run's 20 and 2: these reads hit a shared production cluster.
		runs: Flag.Int("runs").pipe(Flag.withDefault(5)),
		warmup: Flag.Int("warmup").pipe(Flag.withDefault(1)),
		timeout: Flag.Int("timeout").pipe(
			Flag.withDescription("Seconds one query may run"),
			Flag.withDefault(30),
		),
		threads: Flag.Int("threads").pipe(Flag.optional),
		dataset: Flag.String("dataset").pipe(
			Flag.withDescription("Data revision; `compare` refuses runs that differ in it"),
			Flag.optional,
		),
		match: matchFlag,
		verifyResults: Flag.Boolean("verify-results").pipe(
			Flag.withDescription("Hash the rows, so `compare` catches a changed answer"),
			Flag.withDefault(false),
		),
		out: outFlag,
	},
	runTinybirdHandler,
).pipe(Command.withDescription("Measure a suite on Tinybird: elapsed time, rows and bytes read"))

const rootCommand = Command.make("bench-queries").pipe(
	Command.withDescription("Measure ClickHouse query performance"),
	Command.withSubcommands([catalogCommand, fetchCommand, runCommand]),
)

const BenchServicesLive = Tinybird.layer.pipe(Layer.provide(FetchHttpClient.layer))
const BenchLive = Layer.mergeAll(BenchServicesLive, FetchHttpClient.layer, BunServices.layer)

const [command = "", ...commandArgs] = process.argv.slice(2)
const isTinybirdRun = command === "run" && commandArgs.some((arg) => /^--target(=|$)/.test(arg))

if (["catalog", "fetch"].includes(command) || isTinybirdRun) {
	Command.run(rootCommand, { version: "0.2.0" }).pipe(Effect.provide(BenchLive), BunRuntime.runMain)
} else {
	process.exitCode = await runCli(process.argv.slice(2))
}
