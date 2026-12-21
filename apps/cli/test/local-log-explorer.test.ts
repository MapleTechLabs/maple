// The logs explorer's reads as Maple Local runs them: the API's `CH.logs*Query` builders fed by
// `decodeLogsQueryOptions`, sent through the `/local/query` guard and run on chDB.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DateTime, Array as Arr, Effect, Option, Record as Rec, Result, Schema, String as Str } from "effect"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { prepareLocalQuery } from "@maple/local-server/query-guard"
import {
	CH,
	decodeLogsCursor,
	decodeLogsQueryOptions,
	logFacetsOf,
	nextLogsCursor,
} from "@maple/query-engine"
import { LOCAL_ORG_ID } from "@maple/query-engine/local"
import type { CompiledQueryInput } from "@maple/query-engine/ch"
import type { LogsFilters } from "@maple/domain/query-engine"
import { describeWithChdb } from "./libchdb-test-support"

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
/** Anchored to now: the tables' TTL drops rows older than their horizon at insert. */
const BASE_MS = Math.floor((DateTime.nowUnsafe().epochMilliseconds - 2 * DAY_MS) / DAY_MS) * DAY_MS
const at = (hours: number, nanos = "000000000"): string =>
	`${Str.slice(0, 19)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(BASE_MS + hours * HOUR_MS))))}.${nanos}`
const window = { startTime: Str.slice(0, 19)(at(0)), endTime: Str.slice(0, 19)(at(24)) }
const params = { orgId: LOCAL_ORG_ID, ...window }

const TRACE = "0af7651916cd43dd8448eb211c80319a"

const quote = (value: string): string =>
	`'${Str.replaceAll("'", "\\'")(Str.replaceAll("\\", "\\\\")(value))}'`
const mapLiteral = (attributes: Readonly<Record<string, string>>): string =>
	`map(${Arr.join(
		Arr.flatMap(Rec.toEntries(attributes), ([key, value]) => [quote(key), quote(value)]),
		", ",
	)})`

interface Log {
	readonly org?: string
	readonly at: string
	readonly service: string
	readonly severity: string
	readonly body: string
	readonly traceId?: string
	readonly attributes?: Readonly<Record<string, string>>
	readonly resource?: Readonly<Record<string, string>>
	readonly scope?: { readonly name: string; readonly version: string }
}

/** The first severity number of each level in the fixture, as an SDK sets it. */
const SEVERITY_NUMBERS = { INFO: 9, WARN: 13, ERROR: 17 } satisfies Record<string, number>
const severityNumber = (severity: string): number =>
	Option.getOrElse(Rec.get<string, number>(SEVERITY_NUMBERS, Str.toUpperCase(severity)), () => 0)

const prod = { "deployment.environment": "prod", "service.namespace": "shop" }
const staging = { "deployment.environment": "staging", "service.namespace": "shop" }
const jobs = { name: "job-runner", version: "2.1.0" }
const http = { name: "http-server", version: "1.4.0" }

// Two logs share a timestamp (hour 5) so paging must break the tie on the rest of the identity.
const LOGS: ReadonlyArray<Log> = [
	{ at: at(1), service: "api", severity: "INFO", body: "GET /orders 200", resource: prod },
	{ at: at(2), service: "api", severity: "info", body: "GET /orders 200", resource: staging },
	{ at: at(3), service: "api", severity: "ERROR", body: "checkout failed", traceId: TRACE, resource: prod },
	{
		at: at(4),
		service: "worker",
		severity: "WARN",
		body: "retrying job",
		attributes: { "job.id": "42" },
		scope: jobs,
	},
	{
		at: at(5),
		service: "worker",
		severity: "INFO",
		body: "job done",
		attributes: { "job.id": "42" },
		scope: jobs,
	},
	{ at: at(5), service: "api", severity: "INFO", body: "GET /health 200", resource: prod },
	{
		at: at(6, "000000500"),
		service: "api",
		severity: "ERROR",
		body: "payment declined",
		resource: prod,
		scope: http,
	},
	{ org: "other", at: at(3), service: "api", severity: "ERROR", body: "another tenant" },
]

let root: string | undefined
let db: Chdb

/** The guard sets `output_format_json_array_of_rows`, so the engine answers one JSON array. */
const decodeRaw = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
)

/** One read the way the SPA sends it: through the server's read-only guard, then the engine. */
const run = <T>(compiled: CompiledQueryInput<T>): Promise<ReadonlyArray<T>> =>
	Effect.runPromise(
		Effect.gen(function* () {
			const query = Effect.isEffect(compiled) ? yield* compiled : compiled
			const prepared = prepareLocalQuery(db, query.sql, { allowWrites: false })
			if (Result.isFailure(prepared)) return yield* Effect.die(prepared.failure)
			return yield* query.decodeRows(decodeRaw(db.query(prepared.success.sql, "JSONEachRow")))
		}),
	)

const optionsOf = (filters: typeof LogsFilters.Encoded) => Effect.runPromise(decodeLogsQueryOptions(filters))

const page = async (filters: typeof LogsFilters.Encoded, limit: number, cursor: string | null) => {
	const options = await optionsOf(filters)
	const cursorIdentity = cursor === null ? undefined : await Effect.runPromise(decodeLogsCursor(cursor))
	const rows = await run(
		CH.compile(
			CH.logsListQuery({
				...options,
				limit,
				...Option.match(Option.fromUndefinedOr(cursorIdentity), {
					onNone: () => undefined,
					onSome: (cursorIdentity) => ({ cursorIdentity }),
				}),
			}),
			params,
		),
	)
	return { bodies: Arr.map(rows, (row) => row.body), cursor: nextLogsCursor(rows, limit) }
}

const bodies = async (filters: typeof LogsFilters.Encoded) => (await page(filters, 100, null)).bodies

describeWithChdb("logs explorer reads on chDB", () => {
	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-local-log-explorer-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		db.exec(
			`INSERT INTO logs (OrgId, Timestamp, TimestampTime, TraceId, ServiceName, SeverityText, SeverityNumber, Body, LogAttributes, ResourceAttributes, ScopeName, ScopeVersion) VALUES ${Arr.join(
				Arr.map(
					LOGS,
					(log) =>
						`(${quote(log.org ?? LOCAL_ORG_ID)}, ${quote(log.at)}, ${quote(Str.slice(0, 19)(log.at))}, ${quote(log.traceId ?? "")}, ${quote(log.service)}, ${quote(log.severity)}, ${severityNumber(log.severity)}, ${quote(log.body)}, ${mapLiteral(log.attributes ?? {})}, ${mapLiteral(log.resource ?? {})}, ${quote(log.scope?.name ?? "")}, ${quote(log.scope?.version ?? "")})`,
				),
				", ",
			)}`,
		)
	})

	afterAll(() => {
		db?.close()
		if (root !== undefined) rmSync(root, { recursive: true, force: true })
	})

	test("pages newest first, each log once, across a shared timestamp", async () => {
		{
			const seen: Array<string> = []
			let cursor: string | null = null
			let pages = 0
			do {
				const next: { bodies: ReadonlyArray<string>; cursor: string | null } = await page(
					{},
					2,
					cursor,
				)
				seen.push(...next.bodies)
				cursor = next.cursor
				pages += 1
			} while (cursor !== null && pages < 10)
			// The two hour-5 logs tie on the timestamp: their order is the keyset's, but both arrive once.
			expect([seen[0], ...seen.slice(3)]).toEqual([
				"payment declined",
				"retrying job",
				"checkout failed",
				"GET /orders 200",
				"GET /orders 200",
			])
			expect(seen.slice(1, 3).sort()).toEqual(["GET /health 200", "job done"])
			expect(pages).toBe(4)
		}

		// applies includes, excludes, search, trace and attribute filters as the API does
		expect(await bodies({ serviceNames: ["worker"] })).toEqual(["job done", "retrying job"])
		expect(await bodies({ severities: ["ERROR"] })).toEqual(["payment declined", "checkout failed"])
		expect(await bodies({ serviceNames: ["api"], excludedSeverities: ["ERROR"] })).toEqual([
			"GET /health 200",
			"GET /orders 200",
			"GET /orders 200",
		])
		expect(await bodies({ environments: ["staging"] })).toEqual(["GET /orders 200"])
		expect(await bodies({ excludedEnvironments: ["prod"], serviceNames: ["api"] })).toEqual([
			"GET /orders 200",
		])
		expect(await bodies({ search: "declined" })).toEqual(["payment declined"])
		expect(await bodies({ traceId: TRACE })).toEqual(["checkout failed"])
		expect(
			await bodies({
				attributeFilters: [{ key: "job.id", value: "42", mode: "equals" }],
				severities: ["WARN"],
			}),
		).toEqual(["retrying job"])

		{
			// facets count the window per dimension, empty names dropped
			const options = await optionsOf({})
			const facets = logFacetsOf(await run(CH.compileUnion(CH.logsFacetsQuery(options), params)))
			const counts = (items: ReadonlyArray<{ name: string; count: number }>) =>
				Rec.fromEntries(Arr.map(items, (item) => [item.name, item.count] as const))
			expect(counts(facets.services)).toEqual({ api: 5, worker: 2 })
			expect(counts(facets.deploymentEnvs)).toEqual({ prod: 4, staging: 1 })
			expect(counts(facets.namespaces)).toEqual({ shop: 5 })
			expect(Arr.reduce(facets.severities, 0, (sum, item) => sum + item.count)).toBe(7)
		}
		{
			// volume counts agree between raw five-minute buckets and the hourly rollup
			const totals = async (bucketSeconds: number) => {
				const options = await optionsOf({ serviceNames: ["api"] })
				const rows = await run(
					CH.compile(CH.logsTimeseriesQuery({ ...options, groupBy: ["severity"], bucketSeconds }), {
						...params,
						bucketSeconds,
					}),
				)
				const sums = new Map<string, number>()
				Arr.forEach(rows, (row) => {
					const key = Str.toUpperCase(row.groupName)
					sums.set(key, (sums.get(key) ?? 0) + row.count)
				})
				return Rec.fromEntries(sums)
			}
			expect(await totals(300)).toEqual({ INFO: 3, ERROR: 2 })
			expect(await totals(3600)).toEqual({ INFO: 3, ERROR: 2 })
		}

		// The explorer's histogram takes the stream's filters: its bars must count the searched set.
		{
			// volume counts only the logs a body search or a severity floor keeps
			const totals = async (filters: typeof LogsFilters.Encoded, bucketSeconds: number) => {
				const options = await optionsOf(filters)
				const rows = await run(
					CH.compile(CH.logsTimeseriesQuery({ ...options, groupBy: ["severity"], bucketSeconds }), {
						...params,
						bucketSeconds,
					}),
				)
				const sums = new Map<string, number>()
				Arr.forEach(rows, (row) => {
					const key = Str.toUpperCase(row.groupName)
					sums.set(key, (sums.get(key) ?? 0) + row.count)
				})
				return Rec.fromEntries(sums)
			}
			expect(await totals({ search: "orders" }, 300)).toEqual({ INFO: 2 })
			// An hour-aligned bucket would read the rollup, which has no bodies: a search keeps it on raw logs.
			expect(await totals({ search: "orders" }, 3600)).toEqual({ INFO: 2 })
			expect(await totals({ search: "DECLINED" }, 300)).toEqual({ ERROR: 1 })
			expect(await totals({ minSeverity: 13 }, 300)).toEqual({ WARN: 1, ERROR: 2 })
			expect(await totals({ minSeverity: 13 }, 3600)).toEqual({ WARN: 1, ERROR: 2 })
			expect(await totals({ minSeverity: 17, search: "failed" }, 300)).toEqual({ ERROR: 1 })
			// A scope filter reads a column the rollup lacks, so it stays on raw logs as well.
			const jobScope = { key: "otel.scope.name", value: "job-runner", mode: "equals" } as const
			expect(await totals({ attributeFilters: [jobScope] }, 3600)).toEqual({ WARN: 1, INFO: 1 })
		}

		// a severity floor lists that level and above, by severity number
		expect(await bodies({ minSeverity: 13 })).toEqual([
			"payment declined",
			"retrying job",
			"checkout failed",
		])
		expect(await bodies({ minSeverity: 17 })).toEqual(["payment declined", "checkout failed"])
		expect(await bodies({ minSeverity: 21 })).toEqual([])
	})

	test("lists a log's instrumentation scope, and filters on it under its OpenTelemetry keys", async () => {
		{
			const scopeName = { key: "otel.scope.name", value: "job-runner", mode: "equals" } as const
			const rows = await run(
				CH.compile(CH.logsListQuery(await optionsOf({ attributeFilters: [scopeName] })), params),
			)
			expect(Arr.map(rows, (row) => [row.body, row.scopeName, row.scopeVersion])).toEqual([
				["job done", "job-runner", "2.1.0"],
				["retrying job", "job-runner", "2.1.0"],
			])
			expect(await bodies({ attributeFilters: [{ ...scopeName, negated: true }] })).toEqual([
				"payment declined",
				"GET /health 200",
				"checkout failed",
				"GET /orders 200",
				"GET /orders 200",
			])
			expect(
				await bodies({
					attributeFilters: [{ key: "otel.scope.version", value: "1.4", mode: "contains" }],
				}),
			).toEqual(["payment declined"])
			expect(await bodies({ attributeFilters: [{ key: "otel.scope.name", mode: "exists" }] })).toEqual([
				"payment declined",
				"job done",
				"retrying job",
			])
			// An OR group may mix a scope key with a real log attribute.
			const either = { key: "otel.scope.name", value: "http-server", mode: "equals" } as const
			expect(
				await bodies({
					attributeFilters: [{ ...either, or: [{ key: "job.id", value: "42", mode: "equals" }] }],
				}),
			).toEqual(["payment declined", "job done", "retrying job"])
		}
		{
			// attribute keys come from the window's logs
			const rows = await run(CH.compile(CH.attributeKeysQuery({ scope: "log" }), params))
			expect(Arr.map(rows, (row) => row.attributeKey)).toContain("job.id")
		}
	})
})
