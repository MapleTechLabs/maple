import { readRealFile } from "../local-token"
import { MAINTENANCE_TOKEN_HEADER, readMaintenanceToken } from "../maintenance-auth"
// SAFETY-FILE: JSON rows here come from fixed internal formats and are validated before domain use.
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, rm } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import type { Chdb } from "../chdb"
import {
	type DurableFileError,
	durableJson,
	durableRemove,
	durableRename,
	syncDirectory,
} from "../durable-files"
import { withMaintenanceLock } from "../checkpoints"
import { sha256FileSync } from "../checkpoint-digest"
import { computeMultisetDigest, captureSourceSchema } from "./export"
import { assertCatalogExact, listActiveGenerations, rebuildCatalog, verifyActiveGeneration } from "./listing"
import { readArchiveGenerationManifest } from "./manifest"
import { ARCHIVE_SIGNALS, type ArchiveSignalName } from "./signals"
import {
	archiveRoot,
	assertNoSymlink,
	generationManifestPath,
	rangeRoot,
	shardsRoot,
	validateArchiveId,
	validateRangeDate,
	validateSealedRangeDate,
} from "./paths"
import {
	Clock,
	DateTime,
	Effect,
	Option,
	Order,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { describeError } from "../store-errors"
import { ArchiveError } from "./errors"
import { decodeJsonSync, encodeJson } from "../json"

const decodeJsonRecord = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)

const LEDGER_FORMAT_VERSION = 1
const EXPIRATION_FORMAT_VERSION = 3
const SHA256 = /^[0-9a-f]{64}$/

export interface RetiredSignalEvidence {
	readonly signal: ArchiveSignalName
	readonly generationId: string
	readonly manifestSha256: string
	readonly archivedRowCount: number
	readonly contentDigest: string
}

export interface RetiredDayRecord {
	readonly rangeDate: string
	readonly retiredAt: string
	readonly signals: ReadonlyArray<RetiredSignalEvidence>
}

export interface RetiredDayLedger {
	readonly formatVersion: 1
	readonly retiredDays: ReadonlyArray<RetiredDayRecord>
}

interface ExpireOperation {
	readonly formatVersion: 3
	readonly operationId: string
	readonly rangeDate: string
	readonly completedSignals: ReadonlyArray<ArchiveSignalName>
	readonly removingSignal: ArchiveSignalName | null
	readonly archivedGenerations: Readonly<Record<ArchiveSignalName, string>>
}

type Db = Pick<Chdb, "query" | "exec">

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Arr.isArray(value)

const refuse = (message: string): Effect.Effect<never, ArchiveError> =>
	Effect.fail(new ArchiveError({ message }))

const toArchiveError = (cause: unknown): ArchiveError =>
	Schema.is(ArchiveError)(cause) ? cause : new ArchiveError({ message: describeError(cause) })

/** chDB calls, reads, hashes and path builders fail with their own message, as they did when thrown. */
const io = <A>(run: () => A): Effect.Effect<A, ArchiveError> =>
	Effect.try({ try: run, catch: toArchiveError })

/** A durable write failure keeps the syscall's message. */
const durable = <A>(write: Effect.Effect<A, DurableFileError>): Effect.Effect<A, ArchiveError> =>
	write.pipe(Effect.mapError((error) => new ArchiveError({ message: error.message })))

const isSignalName = (value: unknown): value is ArchiveSignalName =>
	typeof value === "string" && Arr.some(ARCHIVE_SIGNALS, (candidate) => candidate.name === value)

const exactKeys = (
	value: Record<string, unknown>,
	keys: readonly string[],
	label: string,
): Effect.Effect<void, ArchiveError> => {
	const expected = new Set(keys)
	const missing = Arr.findFirst(keys, (key) => !Rec.has(value, key))
	if (Option.isSome(missing)) return refuse(`${label} is missing ${missing.value}`)
	const unknown = Arr.findFirst(Rec.keys(value), (key) => !expected.has(key))
	if (Option.isSome(unknown)) return refuse(`${label} has unknown field ${unknown.value}`)
	return Effect.void
}

const requiredString = (
	value: Record<string, unknown>,
	key: string,
	label: string,
): Effect.Effect<string, ArchiveError> => {
	const field = value[key]
	return typeof field !== "string" || field.length === 0
		? refuse(`${label}.${key} must be a string`)
		: Effect.succeed(field)
}

const requiredCount = (
	value: Record<string, unknown>,
	key: string,
	label: string,
): Effect.Effect<number, ArchiveError> => {
	const field = value[key]
	return typeof field !== "number" || !Number.isSafeInteger(field) || field < 0
		? refuse(`${label}.${key} must be a non-negative safe integer`)
		: Effect.succeed(field)
}

const parseSignalEvidence = (value: unknown): Effect.Effect<RetiredSignalEvidence, ArchiveError> =>
	Effect.gen(function* () {
		if (!isRecord(value)) return yield* refuse("retired-day signal evidence must be a record")
		yield* exactKeys(
			value,
			["signal", "generationId", "manifestSha256", "archivedRowCount", "contentDigest"],
			"retired-day signal evidence",
		)
		const signal = yield* requiredString(value, "signal", "retired-day signal evidence")
		if (!isSignalName(signal)) return yield* refuse(`unknown retired-day signal: ${signal}`)
		const manifestSha256 = yield* requiredString(value, "manifestSha256", "retired-day signal evidence")
		if (!SHA256.test(manifestSha256))
			return yield* refuse("retired-day manifestSha256 must be lowercase SHA-256")
		const contentDigest = yield* requiredString(value, "contentDigest", "retired-day signal evidence")
		if (!/^\d+:\d+:\d+:\d+$/.test(contentDigest))
			return yield* refuse("retired-day contentDigest must be a canonical bounded multiset digest")
		const generationId = yield* requiredString(value, "generationId", "retired-day signal evidence").pipe(
			Effect.flatMap((id) => validateArchiveId(id, "retired-day generation")),
		)
		const archivedRowCount = yield* requiredCount(
			value,
			"archivedRowCount",
			"retired-day signal evidence",
		)
		return { signal, generationId, manifestSha256, archivedRowCount, contentDigest }
	})

const parseDayRecord = (value: unknown): Effect.Effect<RetiredDayRecord, ArchiveError> =>
	Effect.gen(function* () {
		if (!isRecord(value)) return yield* refuse("retired-day record must be a record")
		yield* exactKeys(value, ["rangeDate", "retiredAt", "signals"], "retired-day record")
		const signalsRaw = value.signals
		if (!Arr.isArray(signalsRaw)) return yield* refuse("retired-day signals must be an array")
		const signals = yield* Effect.forEach(signalsRaw, (raw: unknown) => parseSignalEvidence(raw))
		const names = Arr.map(signals, (signal) => signal.signal)
		if (names.length !== ARCHIVE_SIGNALS.length || new Set(names).size !== ARCHIVE_SIGNALS.length)
			return yield* refuse("retired-day record must contain each raw signal exactly once")
		if (Arr.some(ARCHIVE_SIGNALS, (signal, index) => names[index] !== signal.name))
			return yield* refuse("retired-day signals are not in canonical order")
		const retiredAt = yield* requiredString(value, "retiredAt", "retired-day record")
		if (Option.getOrUndefined(Option.map(DateTime.make(retiredAt), DateTime.formatIso)) !== retiredAt)
			return yield* refuse("retired-day retiredAt must be canonical ISO-8601")
		const rangeDate = yield* requiredString(value, "rangeDate", "retired-day record").pipe(
			Effect.flatMap(validateRangeDate),
		)
		return { rangeDate, retiredAt, signals }
	})

export const parseRetiredDayLedger = (value: unknown): Effect.Effect<RetiredDayLedger, ArchiveError> =>
	Effect.gen(function* () {
		if (!isRecord(value)) return yield* refuse("retired-day ledger must be a record")
		yield* exactKeys(value, ["formatVersion", "retiredDays"], "retired-day ledger")
		if (value.formatVersion !== LEDGER_FORMAT_VERSION)
			return yield* refuse(
				`unsupported retired-day ledger formatVersion: ${String(value.formatVersion)}`,
			)
		if (!Arr.isArray(value.retiredDays))
			return yield* refuse("retired-day ledger retiredDays must be an array")
		const retiredDays = yield* Effect.forEach(value.retiredDays, (raw: unknown) => parseDayRecord(raw))
		const dates = Arr.map(retiredDays, (day) => day.rangeDate)
		if (Arr.some(Arr.zip(dates, dates.slice(1)), ([previous, date]) => previous >= date))
			return yield* refuse("retired-day ledger dates must be unique and sorted")
		return { formatVersion: LEDGER_FORMAT_VERSION, retiredDays }
	})

export const retiredDayLedgerPath = (dataDir: string): string => `${resolve(dataDir)}.retired-days.json`

export const readRetiredDayLedger = (dataDir: string): Effect.Effect<RetiredDayLedger, ArchiveError> =>
	Effect.gen(function* () {
		const path = retiredDayLedgerPath(dataDir)
		if (!existsSync(path)) return { formatVersion: LEDGER_FORMAT_VERSION, retiredDays: [] }
		const raw = yield* io(() => decodeJsonSync(readRealFile(path, "retired-day ledger")))
		return yield* parseRetiredDayLedger(raw)
	})

const eventDateKey: Readonly<Record<string, string>> = {
	traces: "start_time",
	logs: "timestamp",
	metrics_sum: "timestamp",
	metrics_gauge: "timestamp",
	metrics_histogram: "timestamp",
	metrics_exponential_histogram: "timestamp",
} satisfies Readonly<Record<string, string>>

export class RetiredDayAuthority {
	readonly #dataDir: string
	#ledger: RetiredDayLedger
	#dates: Set<string>

	// Built synchronously at server startup and in tests; a malformed ledger throws its ArchiveError.
	constructor(dataDir: string) {
		this.#dataDir = dataDir
		this.#ledger = Effect.runSync(readRetiredDayLedger(dataDir))
		this.#dates = new Set(Arr.map(this.#ledger.retiredDays, (day) => day.rangeDate))
	}

	isRetired(rangeDate: string): boolean {
		return this.#dates.has(rangeDate)
	}

	hasRetiredDays(): boolean {
		return this.#dates.size > 0
	}

	record(rangeDate: string): RetiredDayRecord | undefined {
		return Option.getOrUndefined(
			Arr.findFirst(this.#ledger.retiredDays, (day) => day.rangeDate === rangeDate),
		)
	}

	// Ingest hot path: called per batch inside serve's never-failing ingest Effect,
	// where a malformed row has always been a defect, so these stay synchronous.
	assertBatchAllowed(datasource: string, ndjson: string): void {
		const filtered = this.filterBatch(datasource, ndjson)
		if (filtered.rejected > 0)
			throw new Error(`telemetry batch contains ${filtered.rejected} row(s) from a retired UTC day`)
	}

	filterBatch(
		datasource: string,
		ndjson: string,
	): { readonly ndjson: string; readonly accepted: number; readonly rejected: number } {
		const key = eventDateKey[datasource]
		if (!key) throw new Error(`unknown raw telemetry datasource: ${datasource}`)
		const accepted: string[] = []
		let rejected = 0
		for (const line of Str.split("\n")(ndjson)) {
			if (line.length === 0) continue
			const row = decodeJsonRecord(line)
			const timestamp = row[key]
			if (typeof timestamp !== "string" || !/^\d{4}-\d{2}-\d{2} /.test(timestamp))
				throw new Error(`encoded ${datasource} row has no canonical UTC timestamp`)
			const rangeDate = Str.slice(0, 10)(timestamp)
			if (this.isRetired(rangeDate)) rejected++
			else accepted.push(line)
		}
		return { ndjson: Arr.join(accepted, "\n"), accepted: accepted.length, rejected }
	}

	commit(record: RetiredDayRecord): Effect.Effect<void, ArchiveError> {
		return Effect.gen({ self: this }, function* () {
			const parsed = yield* parseDayRecord(record)
			const existing = this.record(parsed.rangeDate)
			if (existing) {
				if (encodeJson(existing) !== encodeJson(parsed))
					return yield* refuse(`retired-day evidence changed for ${parsed.rangeDate}`)
				return
			}
			const retiredDays = Arr.sort(
				[...this.#ledger.retiredDays, parsed],
				Order.mapInput(Order.String, (day: RetiredDayRecord) => day.rangeDate),
			)
			const next = yield* parseRetiredDayLedger({ formatVersion: LEDGER_FORMAT_VERSION, retiredDays })
			yield* durable(durableJson(retiredDayLedgerPath(this.#dataDir), next))
			this.#ledger = next
			this.#dates.add(parsed.rangeDate)
		})
	}

	replay(db: Db): Effect.Effect<void, ArchiveError> {
		return removeRetiredDays(db, [...this.#dates])
	}

	replayDay(db: Db, rangeDate: string): Effect.Effect<void, ArchiveError> {
		if (!this.isRetired(rangeDate)) return refuse(`UTC day ${rangeDate} is not retired`)
		return removeUtcDay(db, rangeDate)
	}
}

const parseCount = (text: string, label: string): Effect.Effect<number, ArchiveError> =>
	Effect.gen(function* () {
		const line = Arr.findFirst(Str.split("\n")(text), (candidate) => Str.trim(candidate).length > 0)
		const row: { readonly [key: string]: unknown } = Option.isNone(line)
			? {}
			: yield* io(() => decodeJsonRecord(line.value))
		const count = Number(row.count ?? row["count()"] ?? 0)
		if (!Number.isSafeInteger(count) || count < 0) return yield* refuse(`invalid ${label} count`)
		return count
	})

const liveCount = (
	db: Db,
	table: string,
	column: string,
	rangeDate: string,
): Effect.Effect<number, ArchiveError> =>
	io(() =>
		db.query(
			`SELECT count() AS count FROM ${table} WHERE toDate(${column}, 'UTC') = '${rangeDate}'`,
			"JSONEachRow",
		),
	).pipe(Effect.flatMap((text) => parseCount(text, `${table}/${rangeDate}`)))

const removeUtcDay = (db: Db, rangeDate: string): Effect.Effect<void, ArchiveError> =>
	Effect.forEach(
		ARCHIVE_SIGNALS,
		(signal) =>
			Effect.gen(function* () {
				yield* io(() =>
					db.exec(
						`ALTER TABLE ${signal.name} DELETE WHERE toDate(${signal.eventTimeColumn}, 'UTC') = '${rangeDate}' SETTINGS mutations_sync = 2`,
					),
				)
				if ((yield* liveCount(db, signal.name, signal.eventTimeColumn, rangeDate)) !== 0)
					return yield* refuse(`retired UTC day remains in ${signal.name}/${rangeDate}`)
			}),
		{ discard: true },
	)

const sqlDates = (dates: readonly string[]): string =>
	Arr.join(
		Arr.map(dates, (date) => `'${date}'`),
		", ",
	)

/** Startup repair is bounded by table count, not ledger length. */
const removeRetiredDays = (db: Db, dates: readonly string[]): Effect.Effect<void, ArchiveError> => {
	if (dates.length === 0) return Effect.void
	const allDates = sqlDates(dates)
	return Effect.forEach(
		ARCHIVE_SIGNALS,
		(signal) =>
			Effect.gen(function* () {
				const rows = yield* io(() =>
					db.query(
						`SELECT DISTINCT toString(toDate(${signal.eventTimeColumn}, 'UTC')) AS rangeDate FROM ${signal.name} WHERE toDate(${signal.eventTimeColumn}, 'UTC') IN (${allDates})`,
						"JSONEachRow",
					),
				)
				const decoded = yield* io(() =>
					Arr.map(
						Arr.filter(Str.split("\n")(rows), (line) => Str.trim(line).length > 0),
						(line) => decodeJsonRecord(line).rangeDate,
					),
				)
				const present = Arr.filter(
					decoded,
					(date): date is string => typeof date === "string" && dates.includes(date),
				)
				if (present.length === 0) return
				yield* io(() =>
					db.exec(
						`ALTER TABLE ${signal.name} DELETE WHERE toDate(${signal.eventTimeColumn}, 'UTC') IN (${sqlDates(present)}) SETTINGS mutations_sync = 2`,
					),
				)
				const remainingText = yield* io(() =>
					db.query(
						`SELECT count() AS count FROM ${signal.name} WHERE toDate(${signal.eventTimeColumn}, 'UTC') IN (${sqlDates(present)})`,
						"JSONEachRow",
					),
				)
				const remaining = yield* parseCount(remainingText, `${signal.name}/retired-days`)
				if (remaining !== 0) return yield* refuse(`retired UTC days remain in ${signal.name}`)
			}),
		{ discard: true },
	)
}

export const assertSealedUtcDay = (
	range: string,
	sealingLagHours = 24,
	now = Date.now(),
): Effect.Effect<string, ArchiveError> => validateSealedRangeDate(range, sealingLagHours, now)

const safeSqlPath = (path: string): Effect.Effect<string, ArchiveError> =>
	Str.includes("'")(path) || Str.includes("\\")(path)
		? refuse(`unsafe archive path for chDB: ${path}`)
		: Effect.succeed(path)

const completeArchiveDay = (archiveDir: string, rangeDate: string) =>
	Effect.gen(function* () {
		const listing = yield* listActiveGenerations(archiveDir)
		const errors = Arr.filter(
			listing.errors,
			(error) => error.rangeStart === rangeDate || error.rangeStart === "",
		)
		if (errors.length > 0)
			return yield* refuse(
				`archive date ${rangeDate} is malformed: ${Arr.join(
					Arr.map(errors, (error) => error.error),
					"; ",
				)}`,
			)
		return yield* Effect.forEach(ARCHIVE_SIGNALS, (signal) => {
			const matches = Arr.filter(
				listing.active,
				(generation) => generation.signal === signal.name && generation.rangeStart === rangeDate,
			)
			const [summary, ...extra] = matches
			if (summary === undefined || extra.length > 0)
				return refuse(`archive date ${rangeDate} lacks one active ${signal.name} generation`)
			return Effect.succeed({ signal, summary })
		})
	})

/**
 * Execute the destructive boundary inside the live server while ingest and
 * local queries are quiesced by the caller. The durable ledger is committed
 * before any DELETE. A crash after that boundary is repaired by startup replay;
 * a crash before it leaves all live data intact.
 */
export const retireLiveDayInServer = (options: {
	readonly db: Db
	readonly authority: RetiredDayAuthority
	readonly archiveDir: string
	readonly rangeDate: string
	readonly sealingLagHours?: number
	readonly now?: number
}): Effect.Effect<RetiredDayRecord, ArchiveError> =>
	Effect.gen(function* () {
		const rangeDate = yield* assertSealedUtcDay(
			options.rangeDate,
			options.sealingLagHours ?? 24,
			options.now ?? (yield* Clock.currentTimeMillis),
		)
		const committed = options.authority.record(rangeDate)
		if (committed) {
			yield* options.authority.replayDay(options.db, rangeDate)
			return committed
		}

		const complete = yield* completeArchiveDay(options.archiveDir, rangeDate)
		const evidence = yield* Effect.forEach(complete, ({ signal, summary }) =>
			Effect.gen(function* () {
				yield* verifyActiveGeneration(options.archiveDir, signal.name, rangeDate)
				const manifestPath = yield* io(() =>
					generationManifestPath(options.archiveDir, signal.name, rangeDate, summary.generationId),
				)
				const manifest = yield* readArchiveGenerationManifest(
					options.archiveDir,
					signal.name,
					rangeDate,
					summary.generationId,
				)
				const count = yield* liveCount(options.db, signal.name, signal.eventTimeColumn, rangeDate)
				if (count !== manifest.archivedRowCount)
					return yield* refuse(
						`refusing live retirement: ${signal.name}/${rangeDate} live=${count} archive=${manifest.archivedRowCount}`,
					)
				const schema = yield* captureSourceSchema(options.db, signal)
				const liveDigest = yield* computeMultisetDigest(
					options.db,
					schema,
					`${signal.name} WHERE toDate(${signal.eventTimeColumn}, 'UTC') = '${rangeDate}'`,
				)
				const archiveDigest =
					manifest.archivedRowCount > 0
						? yield* io(() =>
								join(
									shardsRoot(
										options.archiveDir,
										signal.name,
										rangeDate,
										summary.generationId,
									),
									"*.parquet",
								),
							).pipe(
								Effect.flatMap(safeSqlPath),
								Effect.flatMap((glob) =>
									computeMultisetDigest(options.db, schema, `file('${glob}', Parquet)`),
								),
							)
						: liveDigest
				if (liveDigest !== archiveDigest)
					return yield* refuse(
						`refusing live retirement: ${signal.name}/${rangeDate} content digest mismatch`,
					)
				const manifestSha256 = yield* io(() => sha256FileSync(manifestPath))
				return {
					signal: signal.name,
					generationId: summary.generationId,
					manifestSha256,
					archivedRowCount: manifest.archivedRowCount,
					contentDigest: archiveDigest,
				} satisfies RetiredSignalEvidence
			}),
		)

		// Re-read identities and re-hash every shard immediately before the durable
		// commit. No destructive step can resume from stale verification evidence.
		yield* Effect.forEach(
			evidence,
			(item) =>
				Effect.gen(function* () {
					yield* verifyActiveGeneration(options.archiveDir, item.signal, rangeDate)
					const day = yield* completeArchiveDay(options.archiveDir, rangeDate)
					const current = Arr.findFirst(day, (candidate) => candidate.signal.name === item.signal)
					if (Option.isNone(current) || current.value.summary.generationId !== item.generationId)
						return yield* refuse(
							`archive generation changed before retirement commit: ${item.signal}/${rangeDate}`,
						)
					const actualManifestSha = yield* io(() =>
						sha256FileSync(
							generationManifestPath(
								options.archiveDir,
								item.signal,
								rangeDate,
								item.generationId,
							),
						),
					)
					if (actualManifestSha !== item.manifestSha256)
						return yield* refuse(
							`archive manifest changed before retirement commit: ${item.signal}/${rangeDate}`,
						)
				}),
			{ discard: true },
		)

		const retiredAtMillis = options.now ?? (yield* Clock.currentTimeMillis)
		const record: RetiredDayRecord = {
			rangeDate,
			retiredAt: DateTime.formatIso(DateTime.makeUnsafe(retiredAtMillis)),
			signals: evidence,
		}
		yield* options.authority.commit(record)
		yield* removeUtcDay(options.db, rangeDate)
		return record
	})

const expirationRecord = (archiveDir: string): string =>
	join(archiveRoot(archiveDir), ".retention", "expire.json")
const expirationTomb = (archiveDir: string, date: string, signal: string): string =>
	join(archiveRoot(archiveDir), ".retention", "expired", date, signal)

const parseExpireOperation = (value: unknown): Effect.Effect<ExpireOperation, ArchiveError> =>
	Effect.gen(function* () {
		if (!isRecord(value)) return yield* refuse("archive expiration journal must be a record")
		yield* exactKeys(
			value,
			[
				"formatVersion",
				"operationId",
				"rangeDate",
				"completedSignals",
				"removingSignal",
				"archivedGenerations",
			],
			"archive expiration journal",
		)
		if (value.formatVersion !== EXPIRATION_FORMAT_VERSION)
			return yield* refuse(
				`unsupported archive expiration journal version: ${String(value.formatVersion)}`,
			)
		if (!Arr.isArray(value.completedSignals)) return yield* refuse("completedSignals must be an array")
		const completedSignals = yield* Effect.forEach(value.completedSignals, (signal: unknown) =>
			isSignalName(signal)
				? Effect.succeed(signal)
				: refuse(`invalid completed signal: ${String(signal)}`),
		)
		if (new Set(completedSignals).size !== completedSignals.length)
			return yield* refuse("completedSignals contains duplicates")
		if (Arr.some(completedSignals, (signal, index) => signal !== ARCHIVE_SIGNALS[index]?.name))
			return yield* refuse("completedSignals must be a canonical completed prefix")
		const removingSignal = value.removingSignal
		if (removingSignal !== null && !isSignalName(removingSignal)) {
			const shown = yield* io(() => encodeJson(removingSignal))
			return yield* refuse(`invalid removingSignal: ${shown}`)
		}
		const expectedRemoving = ARCHIVE_SIGNALS[completedSignals.length]?.name ?? null
		if (removingSignal !== null && removingSignal !== expectedRemoving)
			return yield* refuse("removingSignal must be the next canonical signal")
		const generationsRaw = value.archivedGenerations
		if (!isRecord(generationsRaw)) return yield* refuse("archivedGenerations must be a record")
		yield* exactKeys(
			generationsRaw,
			Arr.map(ARCHIVE_SIGNALS, (signal) => signal.name),
			"archivedGenerations",
		)
		const generationEntries = yield* Effect.forEach(ARCHIVE_SIGNALS, (signal) =>
			requiredString(generationsRaw, signal.name, "archivedGenerations").pipe(
				Effect.flatMap((id) => validateArchiveId(id, "archive expiration generation")),
				Effect.map((id) => [signal.name, id] as const),
			),
		)
		const archivedGenerations = generationsBySignal(generationEntries)
		const operationId = yield* requiredString(value, "operationId", "archive expiration journal").pipe(
			Effect.flatMap((id) => validateArchiveId(id, "archive expiration operation")),
		)
		const rangeDate = yield* requiredString(value, "rangeDate", "archive expiration journal").pipe(
			Effect.flatMap(validateRangeDate),
		)
		return {
			formatVersion: EXPIRATION_FORMAT_VERSION,
			operationId,
			rangeDate,
			completedSignals,
			removingSignal,
			archivedGenerations,
		}
	})

/** One generation id per raw signal; the annotation keeps every signal named. */
const generationsBySignal = (
	entries: ReadonlyArray<readonly [ArchiveSignalName, string]>,
): Readonly<Record<ArchiveSignalName, string>> => {
	const ids = new Map(entries)
	const of = (name: ArchiveSignalName): string => ids.get(name) ?? ""
	return {
		logs: of("logs"),
		traces: of("traces"),
		metrics_sum: of("metrics_sum"),
		metrics_gauge: of("metrics_gauge"),
		metrics_histogram: of("metrics_histogram"),
		metrics_exponential_histogram: of("metrics_exponential_histogram"),
	}
}

const readExpireOperation = (path: string): Effect.Effect<ExpireOperation | null, ArchiveError> =>
	existsSync(path)
		? io(() => decodeJsonSync(readRealFile(path, "archive expiration journal"))).pipe(
				Effect.flatMap(parseExpireOperation),
			)
		: Effect.succeed(null)

/** Reconcile any interrupted archive operation first; generation still loads lazily to avoid an import cycle. */
const reconcileFirst = (options: {
	readonly dataDir: string
	readonly archiveDir: string
	readonly scratchRoot: string
}): Effect.Effect<void, ArchiveError> =>
	Effect.promise(() => import("./generation")).pipe(
		Effect.flatMap((generation) =>
			Effect.tryPromise({
				try: () =>
					generation.reconcileArchiveGeneration(
						options.dataDir,
						options.archiveDir,
						options.scratchRoot,
					),
				catch: toArchiveError,
			}),
		),
		Effect.asVoid,
	)

/** Run `body` once inside the maintenance lock, which is still a Promise API. */
const underMaintenanceLock = <A>(
	dataDir: string,
	body: Effect.Effect<A, ArchiveError>,
): Effect.Effect<A, ArchiveError> =>
	Effect.tryPromise({
		try: () => withMaintenanceLock(dataDir, randomUUID(), () => Effect.runPromise(body)),
		catch: toArchiveError,
	})

/** Remove one signal's directory for an expired day, resuming from the durable journal. */
const expireSignal = (
	archiveDir: string,
	rangeDate: string,
	path: string,
	op: ExpireOperation,
	signal: (typeof ARCHIVE_SIGNALS)[number],
): Effect.Effect<ExpireOperation, ArchiveError> =>
	Effect.gen(function* () {
		if (op.completedSignals.includes(signal.name)) return op
		if (op.removingSignal !== null && op.removingSignal !== signal.name)
			return yield* refuse(`archive expiration journal is out of canonical order at ${signal.name}`)
		const source = yield* io(() => rangeRoot(archiveDir, signal.name, rangeDate))
		const tomb = expirationTomb(archiveDir, rangeDate, signal.name)
		yield* assertNoSymlink(archiveRoot(archiveDir), source, "archive expiration source")
		yield* assertNoSymlink(archiveRoot(archiveDir), tomb, "archive expiration tombstone")
		if (op.removingSignal === null && !existsSync(source))
			return yield* refuse(
				`archive expiration source vanished before durable removal intent: ${signal.name}/${rangeDate}`,
			)
		if (existsSync(source)) {
			const listing = yield* listActiveGenerations(archiveDir)
			const relevantErrors = Arr.filter(
				listing.errors,
				(error) =>
					error.signal === signal.name &&
					(error.rangeStart === rangeDate || error.rangeStart === ""),
			)
			if (relevantErrors.length > 0)
				return yield* refuse(
					`archive became malformed during expiration: ${signal.name}/${rangeDate}`,
				)
			const current = Arr.filter(
				listing.active,
				(candidate) => candidate.signal === signal.name && candidate.rangeStart === rangeDate,
			)
			const [only, ...others] = current
			if (
				only === undefined ||
				others.length > 0 ||
				only.generationId !== op.archivedGenerations[signal.name]
			)
				return yield* refuse(
					`archive generation changed after expiration intent: ${signal.name}/${rangeDate}`,
				)
			yield* verifyActiveGeneration(archiveDir, signal.name, rangeDate)
		}
		if (existsSync(source) && existsSync(tomb))
			return yield* refuse(
				`archive expiration has both source and tombstone: ${signal.name}/${rangeDate}`,
			)
		const removing = op.removingSignal === null ? { ...op, removingSignal: signal.name } : op
		if (op.removingSignal === null) yield* durable(durableJson(path, removing))
		if (existsSync(source) && !existsSync(tomb)) {
			yield* Effect.tryPromise({
				try: () => mkdir(dirname(tomb), { recursive: true, mode: 0o700 }),
				catch: toArchiveError,
			})
			yield* durable(durableRename(source, tomb))
		}
		if (existsSync(tomb)) {
			yield* Effect.tryPromise({
				try: () => rm(tomb, { recursive: true, force: true }),
				catch: toArchiveError,
			})
			yield* durable(syncDirectory(dirname(tomb)))
		}
		yield* rebuildCatalog(archiveDir, signal.name)
		const done: ExpireOperation = {
			...removing,
			completedSignals: [...removing.completedSignals, signal.name],
			removingSignal: null,
		}
		yield* durable(durableJson(path, done))
		return done
	})

/** Record a new expiration intent for a retired day whose archive is complete. */
const startExpiration = (
	archiveDir: string,
	rangeDate: string,
	retired: RetiredDayRecord,
	path: string,
): Effect.Effect<ExpireOperation, ArchiveError> =>
	Effect.gen(function* () {
		const complete = yield* completeArchiveDay(archiveDir, rangeDate)
		yield* Effect.forEach(ARCHIVE_SIGNALS, (signal) => assertCatalogExact(archiveDir, signal.name), {
			discard: true,
		})
		const archivedGenerations = generationsBySignal(
			Arr.map(complete, ({ signal, summary }) => [signal.name, summary.generationId] as const),
		)
		const mismatch = Arr.findFirst(
			retired.signals,
			(item) => archivedGenerations[item.signal] !== item.generationId,
		)
		if (Option.isSome(mismatch))
			return yield* refuse(
				`active archive generation differs from retired authority: ${mismatch.value.signal}/${rangeDate}`,
			)
		const created: ExpireOperation = {
			formatVersion: EXPIRATION_FORMAT_VERSION,
			operationId: randomUUID(),
			rangeDate,
			completedSignals: [],
			removingSignal: null,
			archivedGenerations,
		}
		yield* durable(durableJson(path, created))
		return created
	})

/** Expire one already-retired archived UTC day. Resumes safely after interruption. */
export const expireArchiveDay = (options: {
	readonly dataDir: string
	readonly archiveDir: string
	readonly scratchRoot: string
	readonly rangeDate: string
}): Effect.Effect<void, ArchiveError> =>
	validateRangeDate(options.rangeDate).pipe(
		Effect.flatMap((rangeDate) =>
			underMaintenanceLock(
				options.dataDir,
				Effect.gen(function* () {
					yield* reconcileFirst(options)
					const ledger = yield* readRetiredDayLedger(options.dataDir)
					const retired = Option.getOrUndefined(
						Arr.findFirst(ledger.retiredDays, (day) => day.rangeDate === rangeDate),
					)
					if (!retired)
						return yield* refuse(
							`refusing archive expiration: UTC day ${rangeDate} is not retired`,
						)
					const path = expirationRecord(options.archiveDir)
					const recorded = yield* readExpireOperation(path)
					const op: ExpireOperation =
						recorded === null
							? yield* startExpiration(options.archiveDir, rangeDate, retired, path)
							: recorded
					if (recorded !== null && recorded.rangeDate !== rangeDate) {
						return yield* refuse(`unfinished archive expiration for ${recorded.rangeDate}`)
					}
					yield* Effect.reduce(
						ARCHIVE_SIGNALS,
						() => op,
						(current, signal) =>
							expireSignal(options.archiveDir, rangeDate, path, current, signal),
					)
					yield* durable(durableRemove(path))
				}),
			),
		),
	)

export const retireLiveDay = (options: {
	readonly dataDir: string
	readonly archiveDir: string
	readonly scratchRoot: string
	readonly rangeDate: string
	readonly port: number
	readonly sealingLagHours?: number
	readonly request?: typeof fetch
}): Effect.Effect<void, ArchiveError> =>
	assertSealedUtcDay(options.rangeDate, options.sealingLagHours ?? 24).pipe(
		Effect.flatMap((rangeDate) =>
			underMaintenanceLock(
				options.dataDir,
				Effect.gen(function* () {
					yield* reconcileFirst(options)
					const token = yield* io(() => readMaintenanceToken(options.dataDir))
					// `request` is the test seam; the server call itself is a local fetch.
					const request = options.request ?? fetch
					const body = yield* io(() =>
						encodeJson({
							archiveDir: resolve(options.archiveDir),
							rangeDate,
							sealingLagHours: options.sealingLagHours ?? 24,
						}),
					)
					const response = yield* Effect.tryPromise({
						try: () =>
							request(`http://127.0.0.1:${options.port}/local/retention/retire`, {
								method: "POST",
								headers: {
									"content-type": "application/json",
									[MAINTENANCE_TOKEN_HEADER]: token,
								},
								body,
							}),
						catch: toArchiveError,
					})
					if (!response.ok) {
						const detail = yield* Effect.promise(() => response.text().catch(() => ""))
						return yield* refuse(detail || `HTTP ${response.status}`)
					}
				}),
			),
		),
	)

// Edge for generation, not yet on Effect; removed when it moves over.
export const readRetiredDayLedgerOrThrow = (dataDir: string): RetiredDayLedger =>
	Effect.runSync(readRetiredDayLedger(dataDir))
