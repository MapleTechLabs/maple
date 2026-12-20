import * as S from "@maple-dev/effect-orm/schema"
import { Effect, Option, Array as Arr, Record as Rec, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { latestSnapshotStatements } from "../generated/clickhouse-schema"
import { clickHouseOnlyColumns } from "./clickhouse-only-columns"
import * as Datasources from "../tinybird/datasources"
import { TINYBIRD_ONLY_DATASOURCES } from "../tinybird/tinybird-only"
import * as Materializations from "../tinybird/materializations"

// The DDL effect-orm renders from the same definitions must match what the emitter ships,
// so moving the self-managed and CLI schemas onto effect-orm migrations changes nothing.

const nameOf = (sql: string): string =>
	Option.getOrElse(
		Option.flatMap(
			Str.match(/CREATE (?:MATERIALIZED VIEW|TABLE) (?:IF NOT EXISTS )?(?:\S+\.)?`?(\w+)`?/)(sql),
			(match) => Option.fromNullishOr(match[1]),
		),
		() => sql,
	)

/** `body` split at commas outside parentheses and quotes. */
const topLevelParts = (body: string): Array<string> => {
	const parts: Array<string> = []
	let depth = 0
	let quoted = false
	let start = 0
	for (let i = 0; i < body.length; i++) {
		const ch = body[i]
		if (ch === "'" && body[i - 1] !== "\\") quoted = !quoted
		else if (!quoted && ch === "(") depth++
		else if (!quoted && ch === ")") depth--
		else if (!quoted && depth === 0 && ch === ",") {
			parts.push(Str.trim(Str.slice(start, i)(body)))
			start = i + 1
		}
	}
	parts.push(Str.trim(Str.slice(start)(body)))
	return parts
}

// Text differences ClickHouse reads the same way: `IF NOT EXISTS`, quoting, whitespace,
// `MergeTree()` vs `MergeTree`, and the order of skip indexes.
const normalize = (sql: string): string => {
	const flat = Str.trim(
		Str.replace(
			/ \)/g,
			")",
		)(
			Str.replace(
				/\( /g,
				"(",
			)(
				Str.replace(
					/\s+/g,
					" ",
				)(
					Str.replace(
						/MergeTree\(\)/g,
						"MergeTree",
					)(Str.replace(/`/g, "")(Str.replace(/IF NOT EXISTS /g, "")(sql))),
				),
			),
		),
	)
	if (!Str.startsWith("CREATE TABLE")(flat)) return flat
	const open = Option.getOrElse(Str.indexOf("(")(flat), () => -1)
	let depth = 0
	let close = open
	for (; close < flat.length; close++) {
		if (flat[close] === "(") depth++
		else if (flat[close] === ")" && --depth === 0) break
	}
	const parts = topLevelParts(Str.slice(open + 1, close)(flat))
	const columns = Arr.filter(parts, (part) => !Str.startsWith("INDEX ")(part))
	const indexes = Arr.filter(parts, (part) => Str.startsWith("INDEX ")(part)).sort()
	return `${Str.slice(0, open + 1)(flat)}${Arr.join([...columns, ...indexes], ", ")}${Str.slice(close)(flat)}`
}

const objects: ReadonlyArray<S.SchemaObject> = [
	...new Set(
		Arr.flatMap([...Rec.values(Datasources), ...Rec.values(Materializations)], (value) =>
			S.isSchemaObject(value) ? [value] : [],
		),
	),
]

const shippedSql = (name: string): string =>
	Option.getOrElse(
		Arr.findFirst(latestSnapshotStatements, (sql) => nameOf(sql) === name),
		() => "",
	)

/** Where the emitter is wrong and effect-orm is right; each needs a migration to fix live tables. */
const KNOWN_DIFFERENCES = {
	// The emitter drops ENGINE_VER, so live self-managed and CLI tables keep no version.
	session_replays: "ENGINE = ReplacingMergeTree(Version)",
	// Ingest-pinned to managed Tinybird, which keeps the version; self-managed copies stay empty.
	search_console_daily: "ENGINE = ReplacingMergeTree(IngestedAt)",
	audit_trail_events: "ENGINE = ReplacingMergeTree(Version)",
	cost_daily: "ENGINE = ReplacingMergeTree(IngestedAt)",
	// On purpose: partitioned in Tinybird only (`TINYBIRD_ONLY_PARTITIONS`).
	service_usage: "PARTITION BY toYYYYMM(Hour)",
} satisfies Record<string, string>

/**
 * Where the emitter keeps one period per table on purpose: self-managed inserts never stamp
 * `RetentionDays`, so a row-level TTL there reads the column default. Rewrites the rendered
 * row-level layout to that form; returns `undefined` for any other table. A primary key may name
 * an expression (`toStartOfHour(Bucket)` on `metric_resources`), so it is matched up to ORDER BY.
 */
const ROW_RETENTION =
	/PARTITION BY \(RetentionDays, (toDate\(\w+\))\) ((?:PRIMARY KEY \(.*?\) )?ORDER BY .*) TTL toDate\(\w+\) \+ toIntervalDay\(RetentionDays\) SETTINGS ttl_only_drop_parts = 1$/
const asOnePeriod = (sql: string): string | undefined =>
	Option.getOrUndefined(
		Option.flatMap(
			Option.all([
				Option.fromNullishOr(ROW_RETENTION.exec(sql)),
				Option.fromNullishOr(/RetentionDays UInt16 DEFAULT (\d+)/.exec(sql)),
			]),
			([layout, days]) =>
				Option.some(
					Str.replace(
						layout[0],
						`PARTITION BY ${layout[1]} ${layout[2]} TTL ${layout[1]} + INTERVAL ${days[1]} DAY`,
					)(sql),
				),
		),
	)

describe("effect-orm DDL parity", () => {
	// The emitter leaves Tinybird-only datasources and the views into them out of self-managed copies.
	const selfManaged = (sql: string): boolean =>
		!TINYBIRD_ONLY_DATASOURCES.has(nameOf(sql)) &&
		!TINYBIRD_ONLY_DATASOURCES.has(
			Option.getOrElse(
				Option.flatMap(Str.match(/^CREATE MATERIALIZED VIEW \S+ TO (\w+)/)(sql), (m) =>
					Option.fromNullishOr(m[1]),
				),
				() => "",
			),
		)
	const renderedAsIs = new Map(
		Arr.map(
			Arr.filter(
				Arr.map(S.renderSchema(Effect.runSync(S.entitiesOf(objects))), normalize),
				selfManaged,
			),
			(sql) => [nameOf(sql), sql],
		),
	)
	const onePeriod = new Set(
		Arr.map(
			Arr.filter([...renderedAsIs], ([, sql]) => asOnePeriod(sql) !== undefined),
			([name]) => name,
		),
	)
	const rendered = new Map(Arr.map([...renderedAsIs], ([name, sql]) => [name, asOnePeriod(sql) ?? sql]))

	it("keeps one period on self-managed copies of the tables that expire each row on its own", () => {
		expect([...onePeriod].sort()).toEqual(
			Arr.filter([...renderedAsIs.keys()], (name) =>
				Str.includes("toIntervalDay(RetentionDays)")(renderedAsIs.get(name) ?? ""),
			).sort(),
		)
		expect(onePeriod.has("traces")).toBe(true)
		// Each self-managed copy keeps its signal's default: the column's DEFAULT, as a fixed TTL.
		for (const name of onePeriod) {
			const days = /RetentionDays UInt16 DEFAULT (\d+)/.exec(renderedAsIs.get(name) ?? "")?.[1]
			expect(days, name).toBeDefined()
			expect(shippedSql(name), name).toContain(` + INTERVAL ${days} DAY`)
		}
	})
	const shippedWithClickHouseOnly = new Map(
		Arr.map(latestSnapshotStatements, (sql) => [nameOf(sql), normalize(sql)]),
	)
	// The emitter appends ClickHouse-only columns that the shared definitions leave out.
	const shipped = new Map(
		Arr.map([...shippedWithClickHouseOnly], ([name, sql]) => [
			name,
			Arr.reduce(clickHouseOnlyColumns.get(name) ?? [], sql, (acc, column) =>
				Str.replace(`, ${column}`, "")(acc),
			),
		]),
	)

	it("ships each ClickHouse-only column", () => {
		for (const [name, columns] of clickHouseOnlyColumns) {
			for (const column of columns) {
				expect.soft(shippedWithClickHouseOnly.get(name)).toContain(column)
				expect.soft(rendered.get(name)).not.toContain(column)
			}
		}

		// renders every object the emitter ships, and nothing else
		expect.soft([...rendered.keys()].sort()).toEqual([...shipped.keys()].sort())

		// renders each object as the emitter does, apart from the known differences
		const differing = Arr.map(
			Arr.filter([...shipped], ([name, sql]) => rendered.get(name) !== sql),
			([name]) => name,
		)
		expect.soft(differing.sort()).toEqual(Rec.keys(KNOWN_DIFFERENCES).sort())
		for (const [name, fragment] of Rec.toEntries(KNOWN_DIFFERENCES)) {
			expect.soft(rendered.get(name)).toContain(fragment)
			expect.soft(shipped.get(name)).not.toContain(fragment)
		}
	})
})
