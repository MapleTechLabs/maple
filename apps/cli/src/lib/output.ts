import {
	Number as Num,
	DateTime,
	Config,
	Effect,
	Option,
	Predicate,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import * as Flag from "effect/cli/Flag"
import * as GlobalFlag from "effect/cli/GlobalFlag"
import { encodeJson, encodeJsonPrettyEffect } from "@maple/local-server/json"
import { bold, dim } from "./style"

/**
 * Default output is pretty-printed JSON with raw numbers, for agents and
 * scripts. `--format table` (or MAPLE_FORMAT=table) renders for humans:
 * aligned columns, rounded numbers with units, nested results as sections.
 * Everything that is not the result (empty-result notes, pagination hints)
 * goes to stderr, so stdout stays machine-clean in both formats.
 */
export type OutputFormat = "json" | "table"

/**
 * `--format` as a global setting, so handlers read the parsed value instead of
 * scanning argv. Register it on the root with `Command.withGlobalFlags`.
 */
export const OutputFormatSetting = GlobalFlag.Setting("format")({
	flag: Flag.Literals("format", ["json", "table"]).pipe(
		Flag.withDescription("Output format: json (default) or table. MAPLE_FORMAT sets the default."),
		Flag.optional,
	),
})

export const printJson = (data: unknown) =>
	encodeJsonPrettyEffect(data).pipe(
		// oxlint-disable-next-line maple/no-effect-or-die -- encoding plain data to JSON cannot fail
		Effect.orDie,
		Effect.flatMap((text) => Effect.sync(() => process.stdout.write(`${text}\n`))),
	)

const isFormat = (value: string | undefined): value is OutputFormat => value === "json" || value === "table"

/** The last `--format` on the command line, in either `--format x` or `--format=x` form. */
export const argvFormat = (argv: ReadonlyArray<string>): OutputFormat | undefined => {
	let found: string | undefined
	for (let i = 0; i < argv.length; i = Num.increment(i)) {
		const arg = argv[i]
		if (arg === "--") break
		if (arg === "--format") found = argv[Num.increment(i)]
		else if (arg !== undefined && Str.startsWith("--format=")(arg))
			found = Str.slice("--format=".length)(arg)
	}
	return isFormat(found) ? found : undefined
}

/** Parsed `--format` when the setting is registered, else argv, then MAPLE_FORMAT; undefined when none chose. */
export const chosenFormat: Effect.Effect<OutputFormat | undefined> = Effect.gen(function* () {
	const setting = yield* Effect.serviceOption(OutputFormatSetting)
	const explicit = Option.match(setting, {
		onSome: Option.getOrUndefined,
		onNone: () => argvFormat(process.argv),
	})
	const env = yield* Config.String("MAPLE_FORMAT").pipe(
		Config.option,
		Effect.map(Option.getOrUndefined),
		Effect.orElseSucceed(() => undefined),
	)
	return explicit ?? (isFormat(env) ? env : undefined)
})

export const resolveFormat: Effect.Effect<OutputFormat> = Effect.map(
	chosenFormat,
	(format) => format ?? "json",
)

const integerFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 })
const decimalFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 })

export const formatCount = (n: number): string =>
	Number.isInteger(n) ? integerFormat.format(n) : decimalFormat.format(n)

/** A 0..1 ratio as a percentage: 0.0077 -> 0.77%, 0.15 -> 15.2%. */
export const formatPercent = (ratio: number): string => {
	if (!Number.isFinite(ratio) || ratio === 0) return "0%"
	const pct = Num.multiply(ratio, 100)
	const digits = pct < 0.01 ? 3 : pct < 10 ? 2 : 1
	return `${Number(pct.toFixed(digits))}%`
}

/** Milliseconds with a unit that keeps 3-4 significant digits. */
export const formatDuration = (ms: number): string => {
	if (!Number.isFinite(ms)) return String(ms)
	const abs = Math.abs(ms)
	if (abs === 0) return "0ms"
	if (abs < 1) return `${Number(Num.multiply(ms, 1000).toFixed(0))}µs`
	if (abs < 100) return `${Number(ms.toFixed(2))}ms`
	if (abs < 1000) return `${Number(ms.toFixed(1))}ms`
	if (abs < 60_000) return `${Number(Num.divideUnsafe(ms, 1000).toFixed(2))}s`
	const totalSeconds = Num.round(Num.divideUnsafe(abs, 1000), 0)
	const minutes = Math.floor(Num.divideUnsafe(totalSeconds, 60))
	const seconds = Num.remainder(totalSeconds, 60)
	return `${ms < 0 ? "-" : ""}${minutes}m${seconds}s`
}

export const formatDecimal = (n: number): string => {
	if (Number.isInteger(n)) return integerFormat.format(n)
	const abs = Math.abs(n)
	// Four decimals would round these to 0; a nonzero value must not read as zero.
	if (abs < 0.00005) return n.toExponential(2)
	const digits = abs >= 100 ? 1 : abs >= 1 ? 2 : 4
	return new Intl.NumberFormat("en-US", { maximumFractionDigits: digits }).format(n)
}

const WAREHOUSE_DATETIME = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/

/**
 * The warehouse prints DateTime64 as `YYYY-MM-DD HH:mm:ss.fffffffff` with no
 * zone, always UTC. JSON output spells it as ISO-8601 with `Z`.
 */
export const utcIso = (value: string): string => {
	const match = WAREHOUSE_DATETIME.exec(value)
	return match === null ? value : `${match[1]}T${match[2]}Z`
}

/** Result fields that hold an instant; log bodies and attributes never match. */
const TIME_KEY = /(^|[a-z])([Tt]ime|[Tt]imestamp|Seen|[Bb]ucket)$/
const ATTRIBUTES_KEY = /[aA]ttributes$/

/**
 * `JSON.stringify` replacer that applies `utcIso` to time fields only, so a
 * log whose text happens to look like a datetime prints unchanged.
 */
export const utcTimestampReplacer = () => {
	const attributeMaps = new WeakSet()
	return function (this: unknown, key: string, value: unknown) {
		if (typeof this === "object" && this !== null && attributeMaps.has(this)) return value
		if (ATTRIBUTES_KEY.test(key) && typeof value === "object" && value !== null) attributeMaps.add(value)
		return typeof value === "string" && TIME_KEY.test(key) ? utcIso(value) : value
	}
}

/** An instant to epoch ms, reading a zoneless one as UTC; NaN when unparseable. */
export const timestampMs = (value: string): number => {
	const iso = Str.replace(/(\.\d{3})\d+/, "$1")(Str.replace(" ", "T")(Str.trim(value)))
	return Option.match(DateTime.make(/Z|[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}Z`), {
		onNone: () => Number.NaN,
		onSome: (dt) => dt.epochMilliseconds,
	})
}

/** `2026-09-25 23:36:29.481465000` -> `2026-09-25 23:36:29Z` (UTC); anything else unchanged. */
export const formatTimestamp = (value: string): string => {
	if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(value)) return value
	const ms = timestampMs(value)
	return Number.isFinite(ms)
		? `${Str.replace("T", " ")(Str.slice(0, 19)(DateTime.formatIso(DateTime.makeUnsafe(ms))))}Z`
		: Str.replace("T", " ")(Str.slice(0, 19)(value))
}

const DURATION_KEY = /(Ms|Duration)$/
const RATE_KEY = /Rate$/
const COUNT_KEY = /(count|Count|throughput|Throughput|total|Total|Sampled|sampleSize)$/
const SCORE_KEY = /^apdex/

/** Format one generic cell by its key's naming convention. */
export const formatByKey = (key: string, value: unknown): string => {
	if (value === null || value === undefined) return ""
	if (typeof value === "number") {
		if (RATE_KEY.test(key)) return formatPercent(value)
		if (DURATION_KEY.test(key)) return formatDuration(value)
		if (COUNT_KEY.test(key)) return formatCount(value)
		if (SCORE_KEY.test(key)) return value.toFixed(3)
		return formatDecimal(value)
	}
	if (typeof value === "string") return formatTimestamp(value)
	if (typeof value === "boolean") return value ? "yes" : "no"
	if (Arr.isArray(value))
		return Arr.join(
			Arr.map(value, (v) => formatByKey(key, v)),
			", ",
		)
	return encodeJson(value)
}

/** `p95Ms` -> `P95`, `avgDurationMs` -> `AVG DURATION`, `errorRate` -> `ERROR RATE`. */
export const headerFor = (key: string): string =>
	Str.toUpperCase(
		Str.replace(/_/g, " ")(Str.replace(/([a-z0-9])([A-Z])/g, "$1 $2")(Str.replace(/Ms$/, "")(key))),
	)

export interface Column<R> {
	readonly header: string
	readonly cell: (row: R) => string
	readonly align?: "left" | "right"
	/** Truncate longer cells with an ellipsis. */
	readonly maxWidth?: number
}

/** One line with no control characters: telemetry values must not move the cursor or restyle the terminal. */
const printable = (s: string): string =>
	// oxlint-disable-next-line no-control-regex -- matching control characters is the point
	Str.replace(/[\u0000-\u001f\u007f-\u009f]/g, "")(Str.replace(/\s*\n\s*/g, " ")(s))

const truncate = (s: string, max: number | undefined): string => {
	const flat = printable(s)
	return max !== undefined && flat.length > max
		? `${Str.slice(0, Num.ReducerMax.combine(1, Num.decrement(max)))(flat)}…`
		: flat
}

export const renderTable = <R>(columns: ReadonlyArray<Column<R>>, rows: ReadonlyArray<R>): string => {
	const cells = Arr.map(rows, (row) => Arr.map(columns, (c) => truncate(c.cell(row), c.maxWidth)))
	const widths = Arr.map(columns, (c, i) =>
		Num.ReducerMax.combineAll([c.header.length, ...Arr.map(cells, (r) => (r[i] ?? "").length)]),
	)
	const pad = (s: string, i: number): string => {
		const fill = Str.repeat(Num.ReducerMax.combine(0, Num.subtract(widths[i] ?? 0, s.length)))(" ")
		return columns[i]?.align === "right" ? `${fill}${s}` : `${s}${fill}`
	}
	const line = (values: ReadonlyArray<string>) => Str.trimEnd(Arr.join(Arr.map(values, pad), "  "))
	const header = bold(line(Arr.map(columns, (c) => c.header)))
	return Arr.join([header, ...Arr.map(cells, line)], "\n")
}

/** Aligned `key  value` lines for a record of scalars. */
export const renderFields = (fields: ReadonlyArray<readonly [string, string]>): string => {
	const width = Num.ReducerMax.combineAll([0, ...Arr.map(fields, ([k]) => k.length)])
	return Arr.join(
		Arr.map(fields, ([k, v]) => `${dim(Str.padEnd(width)(printable(k)))}  ${printable(v)}`),
		"\n",
	)
}

const isScalar = (v: unknown): boolean =>
	v === null || v === undefined || typeof v === "string" || typeof v === "number" || typeof v === "boolean"

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
	Predicate.isObject(v) && !Arr.isArray(v)

/** A cell-per-key table over rows, flattening one level of nesting and joining arrays. */
export const autoTable = (
	rows: ReadonlyArray<unknown>,
	options?: { readonly raw?: boolean; readonly maxWidth?: number },
): string => {
	const flat = Arr.map(rows, (row): Record<string, unknown> => {
		if (!isRecord(row)) return { value: row }
		const out: Record<string, unknown> = {}
		for (const [k, v] of Rec.toEntries(row)) {
			if (isRecord(v)) for (const [k2, v2] of Rec.toEntries(v)) out[`${k}.${k2}`] = v2
			else out[k] = v
		}
		return out
	})
	const keys: Array<string> = []
	for (const row of flat) for (const k of Rec.keys(row)) if (!keys.includes(k)) keys.push(k)
	const raw = options?.raw === true
	const columns = Arr.map(keys, (key): Column<Record<string, unknown>> => ({
		header: raw ? key : headerFor(key),
		cell: (row) => {
			const v = row[key]
			if (!raw) return formatByKey(key, v)
			return v === null || v === undefined ? "" : typeof v === "string" ? v : encodeJson(v)
		},
		align: Arr.some(flat, (row) => typeof row[key] === "number") ? "right" : "left",
		maxWidth: options?.maxWidth ?? 80,
	}))
	return renderTable(columns, flat)
}

/** Generic rendering: scalars as fields, each array property as its own titled table. */
export const autoSections = (data: unknown): ReadonlyArray<Section> => {
	if (Arr.isArray(data)) return [{ body: autoTable(data) }]
	if (!isRecord(data)) return [{ body: formatByKey("value", data) }]
	const fields: Array<readonly [string, string]> = []
	const sections: Array<Section> = []
	for (const [key, value] of Rec.toEntries(data)) {
		if (Arr.isArray(value)) {
			if (value.length > 0) sections.push({ title: headerFor(key), body: autoTable(value) })
		} else if (isRecord(value) && Arr.every(Rec.values(value), isScalar)) {
			for (const [k2, v2] of Rec.toEntries(value)) fields.push([`${key}.${k2}`, formatByKey(k2, v2)])
		} else if (isScalar(value)) {
			fields.push([key, formatByKey(key, value)])
		} else {
			fields.push([key, encodeJson(value)])
		}
	}
	return fields.length > 0 ? [{ body: renderFields(fields) }, ...sections] : sections
}

export interface Section {
	readonly title?: string
	readonly body: string
}

export interface View<A> {
	/** Table-mode rendering; the generic `autoSections` when absent. */
	readonly table?: (data: A) => ReadonlyArray<Section>
	/** Whether the result holds nothing to show; defaults to "every array is empty". */
	readonly isEmpty?: (data: A) => boolean
	/** Printed to stderr when the result is empty, e.g. `No services in the last 6h`. */
	readonly empty?: string
	/** Extra stderr lines in table mode, e.g. a pagination hint. */
	readonly notes?: (data: A) => ReadonlyArray<string>
	/** Raw SQL rows: keep the column names and values as they came. */
	readonly raw?: boolean
}

/** True when `data` is an empty array, or an object whose array properties are all empty. */
export const isEmptyResult = (data: unknown): boolean => {
	if (Arr.isArray(data)) return data.length === 0
	if (!isRecord(data)) return false
	const arrays = Arr.filter(Rec.values(data), (value): value is Array<unknown> => Arr.isArray(value))
	return arrays.length > 0 && Arr.every(arrays, (a) => a.length === 0)
}

export const renderSections = (sections: ReadonlyArray<Section>): string =>
	Arr.join(
		Arr.map(sections, (s) => (s.title === undefined ? s.body : `${bold(s.title)}\n${s.body}`)),
		"\n\n",
	)

/** Format-aware result printer: JSON by default, `--format table` for humans. */
export const printResult = <A>(data: A, view?: View<A>): Effect.Effect<void> =>
	Effect.gen(function* () {
		const format = yield* resolveFormat
		const empty = view?.isEmpty ? view.isEmpty(data) : isEmptyResult(data)
		if (format === "json") {
			const replacer = view?.raw ? undefined : utcTimestampReplacer()
			const text = yield* Schema.encodeEffect(
				Schema.fromJsonString(Schema.Unknown, { replacer, space: 2 }),
				// oxlint-disable-next-line maple/no-effect-or-die -- encoding plain data to JSON cannot fail
			)(data).pipe(Effect.orDie)
			process.stdout.write(`${text}\n`)
		} else if (!empty) {
			const sections = view?.table
				? view.table(data)
				: Arr.isArray(data)
					? [{ body: autoTable(data, { raw: view?.raw === true }) }]
					: autoSections(data)
			process.stdout.write(`${renderSections(sections)}\n`)
			for (const note of view?.notes?.(data) ?? []) process.stderr.write(`${dim(note)}\n`)
		}
		if (empty && view?.empty !== undefined) process.stderr.write(`${view.empty}\n`)
	})
