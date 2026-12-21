// profile_hotspots' reads on a real ClickHouse engine: the stacks query folded into per-function
// totals, callers, stacks and a release diff, the way the MCP tool and the Profiles tab read them,
// scoped to a trace, a span, a process, a pod, a thread or a function.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as CH from "@maple/query-engine/ch"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { callersOf, diffFunctions, heaviestStacks, topFunctions } from "@maple/domain/profiles"
import { DateTime, Number as Num, Option, Result, Schema, Array as Arr, String as Str } from "effect"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import { describeWithChdb } from "./libchdb-test-support"

const ORG = "org_profile_hotspots"
const TRACE = "7f3a4b5c6d7e8f901234567890abcdef"
/** An hour ago on the minute: recent, so the table's TTL keeps it. */
const AT_MS = Math.floor(DateTime.nowUnsafe().epochMilliseconds / 60_000) * 60_000 - 3_600_000

const seconds = (ms: number) =>
	Str.slice(0, 19)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))

const SPAN = "b7ad6b7169203331"

interface Row {
	readonly service?: string
	readonly profileId: string
	readonly sampleType?: string
	readonly traceId?: string
	readonly spanId?: string
	readonly version?: string
	readonly instance?: string
	readonly pod?: string
	readonly thread?: string
	readonly frames: ReadonlyArray<string>
	readonly value: number
}

/** A map literal of one pair, or the empty map. */
const mapOf = (key: string, value: string | undefined) =>
	value === undefined ? "map()" : `map('${key}', '${value}')`

const list = (items: ReadonlyArray<string>) =>
	`[${Arr.join(
		Arr.map(items, (item) => `'${item}'`),
		", ",
	)}]`

const insert = (db: Chdb, rows: ReadonlyArray<Row>) => {
	const values = Arr.map(
		rows,
		(row) =>
			`('${ORG}', '${seconds(AT_MS)}', '${row.service ?? "scraper"}', '${row.profileId}', '${row.sampleType ?? "cpu"}', 'nanoseconds', ${row.value}, 1, 60000000000, ${list(row.frames)}, ${list(Arr.map(row.frames, (frame) => `src/${frame}.ts`))}, [${Arr.join(
				Arr.map(row.frames, () => "1"),
				", ",
			)}], '${row.traceId ?? ""}', '${row.spanId ?? ""}', '${row.version ?? ""}', '${row.instance ?? ""}', ${mapOf(CH.PROFILE_POD_ATTRIBUTE, row.pod)}, ${mapOf(CH.PROFILE_THREAD_ATTRIBUTE, row.thread)})`,
	)
	db.exec(
		`INSERT INTO profiles (OrgId, Timestamp, ServiceName, ProfileId, SampleType, SampleUnit, Value, Samples, DurationNano, Frames, FrameFiles, FrameLines, TraceId, SpanId, ServiceVersion, ServiceInstanceId, ResourceAttributes, SampleAttributes) VALUES ${Arr.join(values, ", ")}`,
	)
}

const StackRow = Schema.Struct({
	frames: Schema.Array(Schema.String),
	files: Schema.Array(Schema.String),
	lines: Schema.Array(CH.CHNumber),
	value: CH.CHNumber,
	totalValue: CH.CHNumber,
	totalStacks: CH.CHNumber,
})

const DimensionsRow = Schema.Struct({
	instances: Schema.Array(Schema.String),
	pods: Schema.Array(Schema.String),
	threads: Schema.Array(Schema.String),
})

/** What narrows a read of `checkout`, as the request carries it. */
interface Narrowing {
	readonly instance?: string
	readonly version?: string
	readonly spanIds?: ReadonlyArray<string>
	readonly attributes?: ReadonlyArray<CH.ProfileAttributeFilter>
	readonly functionName?: string
}

describeWithChdb("profile hotspots", () => {
	let root = ""
	let db: Chdb

	const hotspots = (scope: { readonly traceId?: string }) => {
		const { sql } = compileUnsafe(
			CH.profileStacksQuery({ service: true, unit: true, trace: scope.traceId !== undefined }),
			{
				orgId: ORG,
				serviceName: "scraper",
				sampleType: "cpu",
				sampleUnit: "nanoseconds",
				startTime: seconds(AT_MS - 60_000),
				endTime: seconds(AT_MS + 60_000),
				...Option.match(Option.fromUndefinedOr(scope.traceId), {
					onNone: () => undefined,
					onSome: (traceId) => ({ traceId }),
				}),
			},
		)
		const rows = decodeJsonEachRow(StackRow)(db.query(normalizeSqlForClickHouseClient(sql)))
		const functions = topFunctions({ stacks: rows, totalValue: rows[0]?.totalValue ?? 0 }, 10)
		return {
			totalValue: rows[0]?.totalValue ?? 0,
			functions: Arr.map(functions, (fn) => [fn.name, fn.self, fn.total] as const),
		}
	}

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-profile-hotspots-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		insert(db, [
			// One stack in two profiles: the query sums it into one row.
			{ profileId: "a", frames: ["main", "scrape", "parse"], value: 400 },
			{ profileId: "b", frames: ["main", "scrape", "parse"], value: 200, traceId: TRACE },
			// Recursion: `walk` is on the stack twice, its total counts the stack once.
			{ profileId: "a", frames: ["main", "walk", "walk"], value: 300, traceId: TRACE },
			{ profileId: "b", frames: ["main", "gc"], value: 100 },
			// Another sample type is never mixed into cpu.
			{ profileId: "a", sampleType: "wall", frames: ["main", "sleep"], value: 9000 },
		])
		const checkout = { service: "checkout" }
		const one = { ...checkout, profileId: "p1", version: "1.0", instance: "i-1", pod: "pod-a" }
		const two = { ...checkout, profileId: "p2", version: "1.0", instance: "i-2", pod: "pod-b" }
		const three = { ...checkout, profileId: "p3", version: "2.0", instance: "i-3", pod: "pod-c" }
		insert(db, [
			{ ...one, thread: "main", frames: ["main", "handle", "parse"], value: 400 },
			{ ...one, thread: "main", frames: ["main", "handle", "render"], value: 100 },
			{ ...two, thread: "worker-1", spanId: SPAN, frames: ["main", "worker", "parse"], value: 300 },
			{ ...two, thread: "gc", frames: ["main", "gc"], value: 200 },
			// The next release: `render` took over from `parse`, the collector did not move.
			{ ...three, thread: "main", frames: ["main", "handle", "parse"], value: 100 },
			{ ...three, thread: "main", frames: ["main", "handle", "render"], value: 700 },
			{ ...three, thread: "gc", frames: ["main", "gc"], value: 200 },
		])
	})

	/** `make(value)` when the value is set, so an unset narrowing leaves its key out. */
	const whenSet = <A, B>(value: A | undefined, make: (value: A) => B): B | undefined =>
		Option.getOrUndefined(Option.map(Option.fromUndefinedOr(value), make))

	/** `checkout`'s cpu stacks under a narrowing, compiled the way the registry compiles a request. */
	const read = (narrowing: Narrowing) => {
		const { sql } = compileUnsafe(
			CH.profileStacksQuery({
				service: true,
				unit: true,
				instance: narrowing.instance !== undefined,
				serviceVersion: narrowing.version !== undefined,
				function: narrowing.functionName !== undefined,
				...whenSet(narrowing.spanIds, (spanIds) => ({ spanIds })),
				...whenSet(narrowing.attributes, (attributes) => ({ attributes })),
			}),
			{
				orgId: ORG,
				serviceName: "checkout",
				sampleType: "cpu",
				sampleUnit: "nanoseconds",
				startTime: seconds(AT_MS - 60_000),
				endTime: seconds(AT_MS + 60_000),
				...whenSet(narrowing.instance, (serviceInstanceId) => ({ serviceInstanceId })),
				...whenSet(narrowing.version, (serviceVersion) => ({ serviceVersion })),
				...whenSet(narrowing.functionName, (functionName) => ({ functionName })),
			},
		)
		const rows = decodeJsonEachRow(StackRow)(db.query(normalizeSqlForClickHouseClient(sql)))
		return { stacks: rows, totalValue: rows[0]?.totalValue ?? 0 }
	}

	const selfOf = (narrowing: Narrowing) => {
		const input = read(narrowing)
		return {
			totalValue: input.totalValue,
			self: Arr.filterMap(topFunctions(input, 10), (fn) =>
				fn.self > 0 ? Result.succeed([fn.name, fn.self] as const) : Result.failVoid,
			),
		}
	}

	afterAll(() => {
		db.close()
		rmSync(root, { recursive: true, force: true })
	})

	test("folds a service's stacks into functions by self time", () => {
		expect(hotspots({})).toEqual({
			totalValue: 1000,
			functions: [
				["parse", 600, 600],
				["walk", 300, 300],
				["gc", 100, 100],
				["main", 0, 1000],
				["scrape", 0, 600],
			],
		})

		// reads only the samples linked to the trace
		expect(hotspots({ traceId: TRACE })).toEqual({
			totalValue: 500,
			functions: [
				["walk", 300, 300],
				["parse", 200, 200],
				["main", 0, 500],
				["scrape", 0, 200],
			],
		})

		// narrows to one process
		expect(selfOf({ instance: "i-2" })).toEqual({
			totalValue: 500,
			self: [
				["parse", 300],
				["gc", 200],
			],
		})

		{
			// narrows to a pod (a resource attribute) and to a thread (a sample attribute)
			const pod = { key: CH.PROFILE_POD_ATTRIBUTE, value: "pod-a" }
			const worker = { key: CH.PROFILE_THREAD_ATTRIBUTE, value: "worker-1" }
			expect(selfOf({ attributes: [pod] })).toEqual({
				totalValue: 500,
				self: [
					["parse", 400],
					["render", 100],
				],
			})
			expect(selfOf({ attributes: [worker] })).toEqual({ totalValue: 300, self: [["parse", 300]] })
			// Every pair has to match: no row is on pod-a and on worker-1.
			expect(selfOf({ attributes: [pod, worker] })).toEqual({ totalValue: 0, self: [] })
		}
		{
			// a quote or a backslash in an attribute or a function name is data, not SQL
			const hostile = ["x' OR 1 = 1 --", "pod-a\\", "\\' OR 1 = 1 --"]
			for (const value of hostile) {
				expect(selfOf({ attributes: [{ key: CH.PROFILE_POD_ATTRIBUTE, value }] }).totalValue).toBe(0)
				expect(selfOf({ attributes: [{ key: value, value: "pod-a" }] }).totalValue).toBe(0)
				expect(selfOf({ functionName: value }).totalValue).toBe(0)
			}
		}
		{
			// reads the stacks of one span
			const input = read({ spanIds: [SPAN] })
			expect(
				Arr.map(heaviestStacks(input, undefined, 10), (stack) => [stack.frames, stack.value]),
			).toEqual([[["main", "worker", "parse"], 300]])
		}
		{
			// reads only the stacks a function is on, and who called it
			const input = read({ functionName: "parse" })
			// The total is the function's own: `render` and `gc` stacks are not read at all.
			expect(input.totalValue).toBe(800)
			expect(Arr.map(input.stacks, (stack) => [stack.frames, stack.value])).toEqual([
				[["main", "handle", "parse"], 500],
				[["main", "worker", "parse"], 300],
			])
			const { total, callers } = callersOf(input, "parse", 10)
			expect(total).toBe(800)
			expect(Arr.map(callers, (caller) => [caller.name, caller.file, caller.value])).toEqual([
				["handle", "src/handle.ts", 500],
				["worker", "src/worker.ts", 300],
			])
		}
	})

	test("compares two releases by each function's share of its release", () => {
		const changes = diffFunctions(read({ version: "1.0" }), read({ version: "2.0" }), 10)
		expect(
			Arr.map(changes, (fn) => [
				fn.name,
				fn.beforeSelf,
				fn.afterSelf,
				Num.round(fn.selfShareChange * 100, 0),
			]),
		).toEqual([
			["render", 100, 700, 60],
			["parse", 700, 100, -60],
		])
	})

	test("lists the processes, pods and threads a service's samples came from", () => {
		const { sql } = compileUnsafe(CH.profileDimensionsQuery({ service: true }), {
			orgId: ORG,
			serviceName: "checkout",
			startTime: seconds(AT_MS - 60_000),
			endTime: seconds(AT_MS + 60_000),
		})
		const rows = decodeJsonEachRow(DimensionsRow)(db.query(normalizeSqlForClickHouseClient(sql)))
		expect(
			Arr.map(rows, (row) => Arr.map([row.instances, row.pods, row.threads], Arr.sort(Str.Order))),
		).toEqual([
			[
				["i-1", "i-2", "i-3"],
				["pod-a", "pod-b", "pod-c"],
				["gc", "main", "worker-1"],
			],
		])
		// A service that reported none of them: one row of empty lists, not an error.
		const scraper = compileUnsafe(CH.profileDimensionsQuery({ service: true }), {
			orgId: ORG,
			serviceName: "scraper",
			startTime: seconds(AT_MS - 60_000),
			endTime: seconds(AT_MS + 60_000),
		})
		expect(
			decodeJsonEachRow(DimensionsRow)(db.query(normalizeSqlForClickHouseClient(scraper.sql))),
		).toEqual([{ instances: [], pods: [], threads: [] }])
	})
})
