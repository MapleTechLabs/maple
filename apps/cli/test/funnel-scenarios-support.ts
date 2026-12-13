// Shared by the funnel scenario suite: a small product-analytics simulation, its inserts into a
// chDB store, and a reference funnel written in plain TypeScript that the compiled SQL must match.

import { floor, imul } from "@maple/math"
import * as CH from "@maple/query-engine/ch"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import type { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import {
	DateTime,
	Number as Num,
	Array as Arr,
	Option,
	Order,
	Record as Rec,
	Result,
	String as Str,
} from "effect"

export const MINUTE_MS = 60_000
export const HOUR_MS = 3_600_000
export const DAY_MS = 86_400_000

/** Midnight 25 days back: inside `session_replays`' 30-day TTL for the whole 24-day range. */
export const BASE_MS = floor((DateTime.nowUnsafe().epochMilliseconds - 25 * DAY_MS) / DAY_MS) * DAY_MS
export const RANGE_DAYS = 24

export interface SimEvent {
	/** Milliseconds after {@link BASE_MS}. */
	readonly atMs: number
	/** Sub-millisecond part, 0..999: backends stamp finer than a browser does. */
	readonly micro: number
	readonly seq: number
	readonly source: "browser" | "server" | "mobile"
	readonly sessionId: string
	readonly visitorId: string
	readonly userId: string
	/** The account the user belongs to; `''` on a row that names none. */
	readonly groupId: string
	readonly kind: "navigation" | "custom" | "screen"
	readonly eventName: string
	readonly host: string
	readonly pagePath: string
	readonly attributes: Readonly<Record<string, string>>
}

export interface SimSession {
	readonly sessionId: string
	readonly visitorId: string
	readonly userId: string
	readonly groupId: string
	readonly startMs: number
	readonly referrerHost: string
	readonly utmSource: string
	readonly utmMedium: string
	readonly utmCampaign: string
	readonly country: string
	readonly host: string
	readonly deviceType: string
	readonly browserName: string
}

export interface Dataset {
	readonly orgId: string
	readonly events: ReadonlyArray<SimEvent>
	readonly sessions: ReadonlyArray<SimSession>
}

export const event = (fields: Partial<SimEvent> & Pick<SimEvent, "atMs" | "eventName">): SimEvent => ({
	micro: 0,
	seq: 0,
	source: "browser",
	sessionId: "",
	visitorId: "",
	userId: "",
	groupId: "",
	kind: "custom",
	host: "",
	pagePath: "",
	attributes: {},
	...fields,
})

export const session = (
	fields: Partial<SimSession> & Pick<SimSession, "sessionId" | "startMs">,
): SimSession => ({
	visitorId: "",
	userId: "",
	groupId: "",
	referrerHost: "",
	utmSource: "",
	utmMedium: "",
	utmCampaign: "",
	country: "",
	host: "",
	deviceType: "desktop",
	browserName: "Chrome",
	...fields,
})

/** mulberry32: a seeded generator, so every scenario is the same dataset on every run. */
export const seeded = (seed: number) => {
	let state = seed >>> 0
	const next = (): number => {
		state = (state + 0x6d2b79f5) >>> 0
		let t = state
		t = imul(t ^ (t >>> 15), t | 1)
		t ^= t + imul(t ^ (t >>> 7), t | 61)
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
	return {
		next,
		int: (max: number): number => floor(next() * max),
		chance: (probability: number): boolean => next() < probability,
		pick: <const T extends readonly [unknown, ...ReadonlyArray<unknown>]>(items: T): T[number] =>
			items[floor(next() * items.length)] ?? items[0],
	}
}
export type Rng = ReturnType<typeof seeded>

// Inserts

const quote = (value: string): string =>
	`'${Str.replaceAll("'", "\\'")(Str.replaceAll("\\", "\\\\")(value))}'`

const pad = (value: number, width: number): string => Str.padStart(width, "0")(String(value))

/** `YYYY-MM-DD HH:MM:SS.ffffff` in UTC. */
export const chTimestamp = (offsetMs: number, micro = 0): string =>
	`${Str.replace("T", " ")(Str.slice(0, 23)(DateTime.formatIso(DateTime.makeUnsafe(BASE_MS + offsetMs))))}${pad(micro, 3)}`

const mapLiteral = (attributes: Readonly<Record<string, string>>): string =>
	`map(${Arr.join(
		Arr.flatMap(Rec.toEntries(attributes), ([key, value]) => [quote(key), quote(value)]),
		", ",
	)})`

const INSERT_CHUNK = 2_000

export const insertDataset = (db: Chdb, dataset: Dataset): void => {
	const org = quote(dataset.orgId)
	Arr.forEach(Arr.chunksOf(dataset.events, INSERT_CHUNK), (chunk) => {
		const rows = Arr.map(
			chunk,
			(row) =>
				`(${org}, ${quote(chTimestamp(row.atMs, row.micro))}, ${quote(row.source)}, ${quote(row.sessionId)}, ${row.seq}, ${quote(row.visitorId)}, ${quote(row.userId)}, ${quote(row.groupId)}, ${quote(row.kind)}, ${quote(row.eventName)}, ${quote(row.host)}, ${quote(row.pagePath)}, ${mapLiteral(row.attributes)})`,
		)
		db.exec(
			`INSERT INTO product_events (OrgId, Timestamp, Source, SessionId, Seq, VisitorId, UserId, GroupId, Kind, EventName, Host, PagePath, Attributes) VALUES ${Arr.join(rows, ", ")}`,
		)
	})
	Arr.forEach(Arr.chunksOf(dataset.sessions, INSERT_CHUNK), (chunk) => {
		const rows = Arr.map(
			chunk,
			(row) =>
				`(${org}, ${quote(row.sessionId)}, ${quote(chTimestamp(row.startMs))}, 'ended', ${quote(row.userId)}, 1, ${quote(row.visitorId)}, ${quote(row.groupId)}, ${quote(row.referrerHost)}, ${quote(row.utmSource)}, ${quote(row.utmMedium)}, ${quote(row.utmCampaign)}, ${quote(row.country)}, ${quote(row.host)}, ${quote(row.deviceType)}, ${quote(row.browserName)})`,
		)
		db.exec(
			`INSERT INTO session_replays (OrgId, SessionId, StartTime, Status, UserId, Version, VisitorId, GroupId, ReferrerHost, UtmSource, UtmMedium, UtmCampaign, Country, Host, DeviceType, BrowserName) VALUES ${Arr.join(rows, ", ")}`,
		)
	})
}

// Running the compiled SQL

export interface Range {
	readonly fromMs: number
	readonly toMs: number
}

export const FULL_RANGE: Range = { fromMs: 0, toMs: RANGE_DAYS * DAY_MS }

export const params = (orgId: string, range: Range) => ({
	orgId,
	startTime: Str.slice(0, 19)(chTimestamp(range.fromMs)),
	endTime: Str.slice(0, 19)(chTimestamp(range.toMs)),
})

const decodeFunnel = decodeJsonEachRow(CH.productEventsFunnelRowSchema)
const decodeBreakdown = decodeJsonEachRow(CH.productEventsFunnelBreakdownRowSchema)
const decodeTiming = decodeJsonEachRow(CH.productEventsFunnelTimingRowSchema)
const decodeLeavers = decodeJsonEachRow(CH.productEventsFunnelLeaversRowSchema)

export const run = (db: Chdb, sql: string): string => db.query(normalizeSqlForClickHouseClient(sql))

export const sqlFunnel = (
	db: Chdb,
	orgId: string,
	opts: CH.ProductEventsFunnelOpts,
	range: Range = FULL_RANGE,
): ReadonlyArray<number> =>
	Arr.map(
		decodeFunnel(
			run(
				db,
				CH.compileUnsafe(Result.getOrThrow(CH.productEventsFunnelQuery(opts)), params(orgId, range))
					.sql,
			),
		),
		(row) => row.count,
	)

type GroupCounts = readonly [group: string, counts: ReadonlyArray<number>]
export type BreakdownCounts = ReadonlyArray<GroupCounts>

const byEnteredThenName: Order.Order<GroupCounts> = Order.combine(
	Order.flip(Order.mapInput(Order.Number, (entry: GroupCounts) => entry[1][0] ?? 0)),
	Order.mapInput(Order.String, (entry: GroupCounts) => entry[0]),
)

export const sqlBreakdown = (
	db: Chdb,
	orgId: string,
	opts: CH.ProductEventsFunnelBreakdownOpts,
	range: Range = FULL_RANGE,
): BreakdownCounts => {
	const rows = decodeBreakdown(
		run(
			db,
			CH.compileUnsafe(
				Result.getOrThrow(CH.productEventsFunnelBreakdownQuery(opts)),
				params(orgId, range),
			).sql,
		),
	)
	// Keyed with a prefix so the empty group is still a key.
	const byGroup = Arr.groupBy(rows, (row) => `g:${row.group}`)
	return Arr.sort(
		Arr.map(Rec.toEntries(byGroup), ([group, groupRows]): GroupCounts => [
			Str.slice(2)(group),
			Arr.map(
				Arr.sort(
					groupRows,
					Order.mapInput(Order.Number, (row: (typeof rows)[number]) => row.step),
				),
				(row) => row.count,
			),
		]),
		byEnteredThenName,
	)
}

export interface StepTiming {
	readonly step: number
	readonly p50Ms: number
	readonly p90Ms: number
	readonly sinceStartP50Ms: number
	readonly sinceStartP90Ms: number
}

export const sqlTiming = (
	db: Chdb,
	orgId: string,
	opts: CH.ProductEventsFunnelOpts,
	range: Range = FULL_RANGE,
): ReadonlyArray<StepTiming> =>
	decodeTiming(
		run(
			db,
			CH.compileUnsafe(Result.getOrThrow(CH.productEventsFunnelTimingQuery(opts)), params(orgId, range))
				.sql,
		),
	)

type Leaver = readonly [step: number, next: string, count: number]
export type Leavers = ReadonlyArray<Leaver>

const decodeNames = decodeJsonEachRow(CH.productEventNamesRowSchema)

/** How many people sent each event name, as the Events list counts them. */
export const sqlEventPersons = (
	db: Chdb,
	orgId: string,
	range: Range = FULL_RANGE,
): Readonly<Record<string, number>> =>
	Rec.fromEntries(
		Arr.map(
			decodeNames(run(db, CH.compileUnsafe(CH.productEventNamesQuery(), params(orgId, range)).sql)),
			(row) => [row.eventName, row.persons] as const,
		),
	)

export const sqlLeavers = (
	db: Chdb,
	orgId: string,
	opts: CH.ProductEventsFunnelOpts,
	range: Range = FULL_RANGE,
): Leavers =>
	Arr.map(
		decodeLeavers(
			run(
				db,
				CH.compileUnsafe(
					Result.getOrThrow(CH.productEventsFunnelLeaversQuery(opts)),
					params(orgId, range),
				).sql,
			),
		),
		(row): Leaver => [row.step, row.next, row.count],
	)

// The reference funnel
//
// The intended semantics, independent of the SQL: rows ordered by (millisecond, seq), and rows that
// tie on both in step order. An attempt starts at a step-1 row and takes, for each later step, the
// first later row that matches and is no more than the window after the start, so one row serves
// one step. A person's level is their deepest attempt, and their chain is the earliest attempt
// that gets that deep.

type Filters = NonNullable<CH.ProductEventsFunnelOpts["filters"]>

/**
 * The visitor's first linked user, as `identity_links` resolves it: pairs seen on a session, or on
 * a server or mobile event that carries both ids, the earliest sighting first.
 */
export const linksOf = (dataset: Dataset): ReadonlyMap<string, string> => {
	const first = new Map<string, { userId: string; atUs: number }>()
	const sight = (visitorId: string, userId: string, atUs: number) => {
		if (visitorId === "" || userId === "") return
		const current = first.get(visitorId)
		if (current === undefined || atUs < current.atUs) first.set(visitorId, { userId, atUs })
	}
	Arr.forEach(dataset.sessions, (row) => sight(row.visitorId, row.userId, row.startMs * 1000))
	Arr.forEach(dataset.events, (row) => {
		if (row.source !== "browser") sight(row.visitorId, row.userId, row.atMs * 1000 + row.micro)
	})
	return new Map(Arr.map([...first], ([visitorId, link]) => [visitorId, link.userId]))
}

export const keyOf = (
	keyBy: CH.FunnelKeyBy,
	row: {
		readonly sessionId: string
		readonly visitorId: string
		readonly userId: string
		readonly groupId: string
	},
	links: ReadonlyMap<string, string>,
): string => {
	switch (keyBy) {
		case "session":
			return row.sessionId
		case "group":
			return row.groupId
		case "visitor":
			return row.visitorId
		case "user":
			return row.userId
		case "person":
			return row.userId !== "" ? row.userId : (links.get(row.visitorId) ?? row.visitorId)
	}
}

const SESSION_FIELD = {
	referrerHost: "referrerHost",
	utmSource: "utmSource",
	utmMedium: "utmMedium",
	utmCampaign: "utmCampaign",
	country: "country",
	host: "host",
} as const satisfies Record<CH.FunnelSessionDimension, keyof SimSession>

export const inRange = (atMs: number, range: Range): boolean => atMs >= range.fromMs && atMs <= range.toMs

const sessionMatches = (row: SimSession, filters: Filters): boolean =>
	(filters.country === undefined || row.country === filters.country) &&
	(filters.referrerHost === undefined || row.referrerHost === filters.referrerHost) &&
	(filters.utmSource === undefined || row.utmSource === filters.utmSource) &&
	(filters.utmMedium === undefined || row.utmMedium === filters.utmMedium) &&
	(filters.utmCampaign === undefined || row.utmCampaign === filters.utmCampaign) &&
	(filters.deviceType === undefined || row.deviceType === filters.deviceType) &&
	(filters.browserName === undefined || row.browserName === filters.browserName)

const FILTER_FIELDS = [
	"country",
	"referrerHost",
	"utmSource",
	"utmMedium",
	"utmCampaign",
	"deviceType",
	"browserName",
] as const

const hasFilter = (filters: Filters): boolean =>
	Arr.some(FILTER_FIELDS, (field) => filters[field] !== undefined)

const isView = (row: SimEvent): boolean => row.kind === "navigation" || row.kind === "screen"

/** What a row is called in a leavers list: the page or screen for a view, else the event name. */
const displayName = (row: SimEvent): string =>
	isView(row) && row.pagePath !== "" ? row.pagePath : row.eventName

export const stepMatches = (step: CH.FunnelStep, row: SimEvent): boolean => {
	switch (step.kind) {
		case "event":
			return (
				row.eventName === step.eventName &&
				Arr.every(
					Rec.toEntries(step.attributeEquals ?? {}),
					([key, value]) => row.attributes[key] === value,
				)
			)
		case "page":
			return (
				isView(row) &&
				CH.pagePathMatches(step.pagePath, row.pagePath) &&
				(step.host === undefined || row.host === step.host)
			)
		case "session":
			return false
	}
}

interface FunnelRow {
	readonly key: string
	readonly atMs: number
	readonly seq: number
	readonly matches: ReadonlyArray<boolean>
	/** `drops[k - 1]`: this row is an excluded event that drops the attempts standing at step k. */
	readonly drops: ReadonlyArray<boolean>
	/** `dropsArrival[k - 1]`: it also drops an attempt this same row would move onto step k. */
	readonly dropsArrival: ReadonlyArray<boolean>
	/** Which exclusions the row is, as `0`/`1` per exclusion: the tie order's last part. */
	readonly excluded: string
	readonly name: string
	readonly dimension: string
}

/**
 * A row matching an earlier step sorts first among rows of one millisecond and seq, and an
 * excluded event after the rows that are none.
 */
const stepRank = (row: FunnelRow): string =>
	`${Arr.join(
		Arr.map(row.matches, (matched) => (matched ? "0" : "1")),
		"",
	)}${row.excluded}`

const byOrder: Order.Order<FunnelRow> = Order.combineAll([
	Order.mapInput(Order.Number, (row: FunnelRow) => row.atMs),
	Order.mapInput(Order.Number, (row: FunnelRow) => row.seq),
	Order.mapInput(Order.String, stepRank),
])

/** A breakdown that reads a session dimension, not an event attribute. */
const sessionDimensionOf = (
	breakdownBy: CH.FunnelBreakdownBy | undefined,
): CH.FunnelSessionDimension | undefined =>
	Arr.findFirst(Rec.keys(SESSION_FIELD), (dimension) => dimension === breakdownBy).pipe(
		Option.getOrUndefined,
	)

export interface PersonResult {
	readonly key: string
	readonly level: number
	/** The step rows of the person's chain, in step order. */
	readonly chain: ReadonlyArray<FunnelRow>
	readonly group: string
}

/** The attempt starting at `rows[start]`: each later step's first qualifying row. */
const attemptFrom = (
	rows: ReadonlyArray<FunnelRow>,
	start: number,
	stepCount: number,
	windowMs: number,
): ReadonlyArray<FunnelRow> => {
	const first = rows[start]
	if (first === undefined) return []
	const chain: Array<FunnelRow> = [first]
	let at = start
	for (let step = 1; step < stepCount; step++) {
		const next = Arr.findFirstIndex(
			rows,
			(row, index) => index > at && row.matches[step] === true && row.atMs <= first.atMs + windowMs,
		)
		if (Option.isNone(next)) break
		at = next.value
		const row = rows[at]
		if (row !== undefined) chain.push(row)
	}
	return chain
}

/**
 * The deepest step any attempt reaches when some events drop attempts part way.
 *
 * Every step-1 row starts an attempt, and an attempt is a set of steps it stands at, not one
 * chain: dropped from step 2, it still stands at step 1 and can take a later step-2 row. A row
 * moves an attempt one step, from where it stood before the row. An excluded event is one strictly
 * between its two bounds: the row that reaches `after` is that step and passes, while a row that
 * arrives further inside the range came from inside it and is dropped.
 */
const levelWithExclusions = (rows: ReadonlyArray<FunnelRow>, stepCount: number, windowMs: number): number =>
	Arr.reduce(rows, 0, (best, start, startIndex) => {
		if (start.matches[0] !== true) return best
		let standing = Arr.makeBy(stepCount, (index) => index === 0)
		let depth = 1
		for (const row of Arr.drop(rows, startIndex + 1)) {
			if (row.atMs > start.atMs + windowMs) break
			const before = standing
			standing = Arr.map(before, (stood, index) => {
				const arrives = index > 0 && row.matches[index] === true && before[index - 1] === true
				return (stood && row.drops[index] !== true) || (arrives && row.dropsArrival[index] !== true)
			})
			depth = Num.ReducerMax.combine(
				depth,
				1 + Arr.findLastIndex(standing, (stood) => stood).pipe(Option.getOrElse(() => 0)),
			)
		}
		return Num.ReducerMax.combine(best, depth)
	})

const walk = (
	rows: ReadonlyArray<FunnelRow>,
	stepCount: number,
	windowMs: number,
): ReadonlyArray<FunnelRow> =>
	Arr.reduce(rows, [] as ReadonlyArray<FunnelRow>, (best, row, index) => {
		if (row.matches[0] !== true) return best
		const attempt = attemptFrom(rows, index, stepCount, windowMs)
		return attempt.length > best.length ? attempt : best
	})

const dimensionOfEvent = (
	breakdownBy: CH.FunnelBreakdownBy | undefined,
	row: SimEvent,
	sessionsById: ReadonlyMap<string, SimSession>,
	range: Range,
): string => {
	if (breakdownBy === undefined) return ""
	if (Str.startsWith("attribute:")(breakdownBy))
		return row.attributes[Str.slice("attribute:".length)(breakdownBy)] ?? ""
	if (breakdownBy === "host") return row.host
	const owner = sessionsById.get(row.sessionId)
	const dimension = sessionDimensionOf(breakdownBy)
	if (owner === undefined || dimension === undefined || !inRange(owner.startMs, range)) return ""
	return owner[SESSION_FIELD[dimension]]
}

export const referencePersons = (
	dataset: Dataset,
	opts: CH.ProductEventsFunnelOpts,
	range: Range = FULL_RANGE,
	breakdownBy?: CH.FunnelBreakdownBy,
): ReadonlyArray<PersonResult> => {
	const links = linksOf(dataset)
	const filters = opts.filters ?? {}
	const sessionsById = new Map(Arr.map(dataset.sessions, (row) => [row.sessionId, row]))
	const population = hasFilter(filters)
		? new Set(
				Arr.map(
					Arr.filter(
						dataset.sessions,
						(row) => inRange(row.startMs, range) && sessionMatches(row, filters),
					),
					(row) => keyOf(opts.keyBy, row, links),
				),
			)
		: undefined
	const admitted = (key: string): boolean => key !== "" && (population === undefined || population.has(key))

	const exclusions = opts.exclusions ?? []
	const stepCount = opts.steps.length
	const eventRows = Arr.flatMap(dataset.events, (row): ReadonlyArray<FunnelRow> => {
		const key = keyOf(opts.keyBy, row, links)
		const matches = Arr.map(opts.steps, (step) => stepMatches(step, row))
		const excluding = Arr.map(exclusions, (exclusion) => stepMatches(exclusion.step, row))
		const relevant = Arr.some(matches, (matched) => matched) || Arr.some(excluding, (matched) => matched)
		if (!inRange(row.atMs, range) || !admitted(key) || !relevant) return []
		return [
			{
				key,
				atMs: row.atMs,
				seq: row.seq,
				matches,
				// Step k is covered by an exclusion sitting between `after` and `before` when after <= k < before.
				drops: Arr.makeBy(stepCount, (index) =>
					Arr.some(
						exclusions,
						(exclusion, at) =>
							excluding[at] === true &&
							(exclusion.after ?? 1) <= index + 1 &&
							index + 1 < (exclusion.before ?? stepCount),
					),
				),
				dropsArrival: Arr.makeBy(stepCount, (index) =>
					Arr.some(
						exclusions,
						(exclusion, at) =>
							excluding[at] === true &&
							(exclusion.after ?? 1) < index + 1 &&
							index + 1 < (exclusion.before ?? stepCount),
					),
				),
				excluded: Arr.join(
					Arr.map(excluding, (matched) => (matched ? "1" : "0")),
					"",
				),
				name: displayName(row),
				// A row read only for an exclusion is not part of the funnel: it names no group.
				dimension: Arr.some(matches, (matched) => matched)
					? dimensionOfEvent(breakdownBy, row, sessionsById, range)
					: "",
			},
		]
	})
	const first = opts.steps[0]
	const entryRows =
		first?.kind === "session"
			? Arr.flatMap(dataset.sessions, (row): ReadonlyArray<FunnelRow> => {
					const key = keyOf(opts.keyBy, row, links)
					if (!inRange(row.startMs, range) || !admitted(key)) return []
					if (row[SESSION_FIELD[first.dimension]] !== first.value) return []
					const dimension = sessionDimensionOf(breakdownBy)
					return [
						{
							key,
							atMs: row.startMs,
							seq: 0,
							matches: Arr.map(opts.steps, (_, index) => index === 0),
							drops: Arr.map(opts.steps, () => false),
							dropsArrival: Arr.map(opts.steps, () => false),
							excluded: Arr.join(
								Arr.map(exclusions, () => "0"),
								"",
							),
							name: "$session_entry",
							dimension: dimension === undefined ? "" : row[SESSION_FIELD[dimension]],
						},
					]
				})
			: []

	const byKey = Arr.groupBy([...entryRows, ...eventRows], (row) => row.key)
	return Arr.map(Rec.toEntries(byKey), ([key, rows]): PersonResult => {
		const sorted = Arr.sort(rows, byOrder)
		// With exclusions only the level is defined: the engine refuses the details too.
		const chain = exclusions.length > 0 ? [] : walk(sorted, stepCount, opts.windowSeconds * 1_000)
		return {
			key,
			level:
				exclusions.length > 0
					? levelWithExclusions(sorted, stepCount, opts.windowSeconds * 1_000)
					: chain.length,
			chain,
			group: Option.match(
				Arr.findFirst(sorted, (row) => row.dimension !== ""),
				{ onNone: () => "", onSome: (row) => row.dimension },
			),
		}
	})
}

const countsOf = (persons: ReadonlyArray<PersonResult>, stepCount: number): ReadonlyArray<number> =>
	Arr.makeBy(stepCount, (index) => Arr.filter(persons, (person) => person.level >= index + 1).length)

export const referenceFunnel = (
	dataset: Dataset,
	opts: CH.ProductEventsFunnelOpts,
	range: Range = FULL_RANGE,
): ReadonlyArray<number> => countsOf(referencePersons(dataset, opts, range), opts.steps.length)

export const referenceBreakdown = (
	dataset: Dataset,
	opts: CH.ProductEventsFunnelBreakdownOpts,
	range: Range = FULL_RANGE,
): BreakdownCounts => {
	const persons = referencePersons(dataset, opts, range, opts.breakdownBy)
	const groups = Arr.groupBy(persons, (person) => person.group)
	return Arr.take(
		Arr.sort(
			Arr.map(Rec.toEntries(groups), ([group, members]): GroupCounts => [
				group,
				countsOf(members, opts.steps.length),
			]),
			byEnteredThenName,
		),
		opts.limit ?? 10,
	)
}

/** ClickHouse's `quantile` over a small set: linear interpolation between the neighbours. */
const quantile = (values: ReadonlyArray<number>, level: number): number => {
	if (values.length === 0) return 0
	const sorted = Arr.sort(values, Order.Number)
	const position = level * (sorted.length - 1)
	const low = floor(position)
	const lower = sorted[low] ?? 0
	const upper = sorted[Num.ReducerMin.combine(low + 1, sorted.length - 1)] ?? lower
	return lower + (upper - lower) * (position - low)
}

export const referenceTiming = (
	dataset: Dataset,
	opts: CH.ProductEventsFunnelOpts,
	range: Range = FULL_RANGE,
): ReadonlyArray<StepTiming> => {
	const persons = referencePersons(dataset, opts, range)
	return Arr.makeBy(opts.steps.length - 1, (index) => {
		const step = index + 2
		const spansFrom = (from: number) =>
			Arr.flatMap(persons, (person) => {
				const to = person.chain[step - 1]
				const start = person.chain[from]
				return to === undefined || start === undefined ? [] : [to.atMs - start.atMs]
			})
		const previous = spansFrom(step - 2)
		const start = spansFrom(0)
		return {
			step,
			p50Ms: quantile(previous, 0.5),
			p90Ms: quantile(previous, 0.9),
			sinceStartP50Ms: quantile(start, 0.5),
			sinceStartP90Ms: quantile(start, 0.9),
		}
	})
}

export const referenceLeavers = (
	dataset: Dataset,
	opts: CH.ProductEventsFunnelOpts,
	range: Range = FULL_RANGE,
	perStep = 6,
): Leavers => {
	const links = linksOf(dataset)
	const persons = referencePersons(dataset, opts, range)
	const eventsByKey = Arr.groupBy(
		Arr.filter(dataset.events, (row) => inRange(row.atMs, range)),
		(row) => keyOf(opts.keyBy, row, links),
	)
	const nexts = Arr.flatMap(persons, (person) => {
		const last = person.chain[person.level - 1]
		if (last === undefined || person.level >= opts.steps.length) return []
		// The first event after the last step's row; candidates that tie break by name.
		const later = Arr.sort(
			Arr.filter(
				eventsByKey[person.key] ?? [],
				(row) => row.atMs > last.atMs || (row.atMs === last.atMs && row.seq > last.seq),
			),
			Order.combineAll([
				Order.mapInput(Order.Number, (row: SimEvent) => row.atMs),
				Order.mapInput(Order.Number, (row: SimEvent) => row.seq),
				Order.mapInput(Order.String, displayName),
			]),
		)
		const next = later[0]
		return [
			{
				step: person.level + 1,
				next: next === undefined ? "" : displayName(next),
			},
		]
	})
	const counted = Arr.map(
		Rec.toEntries(Arr.groupBy(nexts, (entry) => `${entry.step}:${entry.next}`)),
		([, members]): Leaver => [members[0].step, members[0].next, members.length],
	)
	const byCountThenName: Order.Order<Leaver> = Order.combine(
		Order.flip(Order.mapInput(Order.Number, (entry: Leaver) => entry[2])),
		Order.mapInput(Order.String, (entry: Leaver) => entry[1]),
	)
	return Arr.flatMap(Arr.sort(Arr.dedupe(Arr.map(counted, (entry) => entry[0])), Order.Number), (step) =>
		Arr.take(
			Arr.sort(
				Arr.filter(counted, (entry) => entry[0] === step),
				byCountThenName,
			),
			perStep,
		),
	)
}
