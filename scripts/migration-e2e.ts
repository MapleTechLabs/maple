#!/usr/bin/env bun
/**
 * Moves an organization to Maple on a running local stack, the way a person and their coding agent do,
 * and compares what arrives in the warehouse with what the runner uploaded, row by row.
 *
 *   bun --env-file=<stack env> scripts/migration-e2e.ts --fake
 *   SENTRY_AUTH_TOKEN=… bun --env-file=<stack env> scripts/migration-e2e.ts --adapter sentry
 *
 * How to set up the stack: docs/migration-e2e.md
 */
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { parseArgs } from "node:util"
import { Array as Arr, Number as Num, Schema } from "effect"
import type { V2Migration, V2MigrationItem } from "@maple/domain/http/v2"
import {
	MIGRATION_CHECK_AFTER_MS,
	MIGRATION_CHECK_DAYS,
	MIGRATION_HISTORY_SIGNALS,
	MIGRATION_LATE_RECORDS_MS,
	type MigrationFileSignal,
} from "@maple/domain/migration/model"
import {
	MigrationEventRecord,
	MigrationIssueRecord,
	MigrationLogRecord,
	MigrationMetricRecord,
	MigrationSpanRecord,
} from "@maple/domain/migration/spec"
import { repository, serve, shipped } from "../apps/landing/src/__tests__/migrate/kit"
import { startOldTools } from "./migration-e2e/old-tools"

const { values: options } = parseArgs({
	options: {
		/** A tool Maple ships an adapter for. Can be given more than once. */
		adapter: { type: "string", multiple: true },
		/** Fakes of the old tools instead of real accounts. All four when no adapter is named. */
		fake: { type: "boolean", default: false },
		api: { type: "string", default: "http://127.0.0.1:3472" },
		/** Days of history to move. */
		days: { type: "string", default: "7" },
		/** A shell command to run after each step, with its name in E2E_STEP and the repository in E2E_REPO. */
		"after-step": { type: "string" },
	},
})

const READY = ["sentry", "posthog", "signoz"]
const adapters = options.adapter ?? (options.fake ? READY : [])
if (adapters.length === 0)
	throw new Error(`Name a tool with --adapter: ${Arr.join(READY, ", ")}. Or use --fake.`)

const needed = (name: string) => {
	const value = process.env[name]
	if (!value) throw new Error(`${name} is not set. See docs/migration-e2e.md.`)
	return value
}
const PASSWORD = needed("MAPLE_ROOT_PASSWORD")
const WAREHOUSE = { url: needed("TINYBIRD_HOST"), token: needed("TINYBIRD_TOKEN") }
const db = new Bun.SQL(needed("MAPLE_PG_URL"))

const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 24 * HOUR
const NANOS = 1_000_000n

// ------------------------------------------------------------------------------------------ output

const cleanUps: Array<() => void | Promise<void>> = []
/** Also when the run fails. The last one goes first: a rule before the destination it sends to. */
const atEnd = (cleanUp: () => void | Promise<void>) => void cleanUps.unshift(cleanUp)

const failures: Array<string> = []
const say = (text: string) => console.log(text)
const verify = (what: string, isTrue: boolean, detail = "") => {
	if (!isTrue) failures.push(`${what} ${detail}`)
	say(`  ${isTrue ? "ok  " : "FAIL"} ${what}${isTrue || detail === "" ? "" : `: ${detail}`}`)
}
const step = async <A>(name: string, run: () => Promise<A>): Promise<A> => {
	const startedAt = Date.now()
	say(`\n${name}`)
	const result = await run()
	say(`  ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)
	return result
}
/** Before the names of the second migration's steps. */
let round = ""
const afterStep = async (name: string) => {
	const command = options["after-step"]
	if (command === undefined) return
	const child = spawn("sh", ["-c", command], {
		stdio: "inherit",
		env: { ...process.env, E2E_STEP: `${round}${name}`, E2E_REPO: repo.path(".") },
	})
	const code = await new Promise<number | null>((ended) => child.on("close", ended))
	if (code !== 0) throw new Error(`The command after the step ${round}${name} ended with ${code}.`)
}
const until = async <A>(what: string, minutes: number, look: () => Promise<A | null>): Promise<A> => {
	const end = Date.now() + minutes * MINUTE
	for (;;) {
		const found = await look()
		if (found !== null) return found
		if (Date.now() > end) throw new Error(`Gave up after ${minutes} minutes: ${what}`)
		await Bun.sleep(2000)
	}
}

// ------------------------------------------------------------------------------------------- Maple

let session = ""
const api = async <A = unknown>(method: string, path: string, body?: unknown): Promise<A> => {
	const response = await fetch(`${options.api}${path}`, {
		method,
		headers: { authorization: `Bearer ${session}`, "content-type": "application/json" },
		...(body === undefined ? undefined : { body: JSON.stringify(body) }),
	})
	if (!response.ok)
		throw new Error(`${method} ${path} answered ${response.status}: ${await response.text()}`)
	return (await response.json()) as A
}
const deleteAtEnd = (path: string) =>
	atEnd(async () => {
		await api("DELETE", path)
	})
const migrationNow = async () => {
	const { migration } = await api<{ migration: V2Migration | null }>("GET", "/v2/migrations/current")
	if (migration === null) throw new Error("There is no migration.")
	return migration
}
const expectStep = async (...codes: ReadonlyArray<string>) => {
	const { next_step } = await migrationNow()
	verify(`get_migration is at ${Arr.join(codes, " or ")}`, codes.includes(next_step.code), next_step.code)
}

/** Every file the runner uploads passes here, so the script knows the rows without asking Maple. */
const uploads = new Map<string, string>()
let onUpload: () => Response | undefined = () => undefined
const recorder = () =>
	serve(async (request) => {
		const { pathname, search, searchParams } = new URL(request.url)
		const body = await request.arrayBuffer()
		const response = await fetch(`${options.api}${pathname}${search}`, {
			method: request.method,
			headers: request.headers,
			...(body.byteLength === 0 ? undefined : { body }),
		})
		const isUpload = pathname.endsWith("/files") && searchParams.get("check_only") === null
		if (isUpload && response.ok) {
			const [tool, signal, day, part] = Arr.map(["tool", "signal", "day", "part"], (name) =>
				searchParams.get(name),
			)
			uploads.set(`${tool} ${signal} ${day} ${part}`, new TextDecoder().decode(Bun.gunzipSync(body)))
			const instead = onUpload()
			if (instead) return instead
		}
		// `retry-after` and the like pass through. The body is unpacked by now.
		const headers = new Headers(response.headers)
		headers.delete("content-encoding")
		headers.delete("content-length")
		return new Response(await response.arrayBuffer(), { status: response.status, headers })
	}, atEnd)

// --------------------------------------------------------------------------------- old tools, agent

const hex = (bytes: number) => randomBytes(bytes).toString("hex")

const now = Date.now()
const startOfToday = Math.floor(now / DAY) * DAY
/**
 * Two services switched the day before yesterday, one an hour after the other. The third switched just
 * before midnight: Maple hears of it when the history of the others is in.
 */
const liveAts = [startOfToday - 28 * HOUR, startOfToday - 27 * HOUR, startOfToday - HOUR] as const
const [firstLiveAt] = liveAts

const env: Record<string, string> = {}
const names: Record<string, string> = {}
const repo = repository(
	Arr.map(adapters, (tool) => shipped(`${tool}.mjs`)),
	"node",
	atEnd,
)
const flags = Arr.flatMap(adapters, (tool) => ["--adapter", `${tool}.mjs`])
const agent = async (...args: ReadonlyArray<string>) => {
	const ran = await repo.run(args, env)
	if (ran.code !== 0) throw new Error(`run.mjs ${args[0]} ended with ${ran.code}:\n${ran.output}`)
	return ran.output
}
const tool = (name: string, input: unknown) => agent("tool", name, JSON.stringify(input))

/** New names each time: the warehouse still has the live rows of the last run. */
const rename = (services: ReadonlyArray<string>, newName = (service: string) => service) => {
	const run = hex(3)
	for (const service of services) names[service] = `${newName(service)}-${run}`
	repo.write(".maple-migration/services.json", JSON.stringify(names))
}
const setUpOldTools = async () => {
	if (options.fake) {
		const fakes = await startOldTools(liveAts, now, atEnd)
		for (const name of adapters) Object.assign(env, fakes.envs.get(name))
		rename(Object.keys(fakes.services), (service) => fakes.services[service] ?? service)
		return
	}
	for (const name of adapters) {
		const { default: adapter } = (await import(shipped(`${name}.mjs`))) as {
			default: { env: Record<string, unknown> }
		}
		for (const key of Object.keys(adapter.env)) if (process.env[key]) env[key] = process.env[key]
	}
}

// ----------------------------------------------------------------------------------- live telemetry

/** A log, a span and a point of two metrics every 5 minutes from the switch until now, as the services send them. */
const sendLive = async (live: Live, key: string) => {
	const send = async (path: string, body: unknown) => {
		const response = await fetch(`${needed("MAPLE_INGEST_PUBLIC_URL")}${path}`, {
			method: "POST",
			headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
			body: JSON.stringify(body),
		})
		if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`)
	}
	for (const [service, liveAt] of live) {
		const times = Arr.makeBy(Math.floor((now - liveAt) / (5 * MINUTE)) + 1, (index) =>
			String(BigInt(liveAt + index * 5 * MINUTE) * NANOS),
		)
		const resource = {
			attributes: [
				{ key: "service.name", value: { stringValue: service } },
				{ key: "deployment.environment.name", value: { stringValue: "production" } },
			],
		}
		const scope = { name: "migration-e2e" }
		await send("/v1/logs", {
			resourceLogs: [
				{
					resource,
					scopeLogs: [
						{
							scope,
							logRecords: Arr.map(times, (timeUnixNano) => ({
								timeUnixNano,
								severityNumber: 9,
								severityText: "INFO",
								body: { stringValue: "live" },
							})),
						},
					],
				},
			],
		})
		await send("/v1/traces", {
			resourceSpans: [
				{
					resource,
					scopeSpans: [
						{
							scope,
							spans: Arr.map(times, (startTimeUnixNano) => ({
								traceId: hex(16),
								spanId: hex(8),
								name: "POST /orders",
								kind: 2,
								startTimeUnixNano,
								endTimeUnixNano: String(BigInt(startTimeUnixNano) + 40n * NANOS),
								attributes: [],
								status: {},
							})),
						},
					],
				},
			],
		})
		await send("/v1/metrics", {
			resourceMetrics: [
				{
					resource,
					scopeMetrics: [
						{
							scope,
							metrics: [
								{
									name: "orders.live",
									gauge: {
										dataPoints: Arr.map(times, (timeUnixNano) => ({
											timeUnixNano,
											startTimeUnixNano: timeUnixNano,
											asDouble: 1,
										})),
									},
								},
								{
									name: "orders.live.count",
									sum: {
										aggregationTemporality: 1,
										isMonotonic: true,
										dataPoints: Arr.map(times, (timeUnixNano) => ({
											timeUnixNano,
											startTimeUnixNano: timeUnixNano,
											asDouble: 1,
										})),
									},
								},
							],
						},
					],
				},
			],
		})
	}
	// The live rows of product events, to compare their retention with.
	const response = await fetch(`${needed("MAPLE_INGEST_PUBLIC_URL")}/v1/events`, {
		method: "POST",
		headers: { authorization: `Bearer ${key}`, "content-type": "application/x-ndjson" },
		body: JSON.stringify({ name: "live", user_id: "user_1", timestamp: new Date(now).toISOString() }),
	})
	if (!response.ok) throw new Error(`/v1/events answered ${response.status}: ${await response.text()}`)
}

// -------------------------------------------------------------------------------------- comparison

interface Row {
	/** Everything that has to be the same in the old tool and in Maple, as text. */
	readonly key: string
	readonly service: string
	readonly at: bigint
}
interface Day {
	readonly tool: string
	readonly signal: MigrationFileSignal
	readonly day: string
}

const nanosOf = (time: string) => {
	const [, seconds = "", fraction = "", zone = "Z"] =
		/^(.*?:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-].*)$/.exec(time) ?? []
	return BigInt(new Date(`${seconds}${zone}`).getTime()) * NANOS + BigInt(fraction.padEnd(9, "0"))
}
const keyOf = (...parts: ReadonlyArray<string | number | bigint | undefined>) =>
	Arr.join(
		Arr.map(parts, (part) => String(part ?? "")),
		"|",
	)
const START = 200

const RecordOf = Schema.fromJsonString(
	Schema.Union([
		MigrationLogRecord,
		MigrationSpanRecord,
		MigrationMetricRecord,
		MigrationEventRecord,
		MigrationIssueRecord,
	]),
)
const readRecord = Schema.decodeUnknownSync(RecordOf)

const rowOf = (line: string): Row => {
	const record = readRecord(line)
	const service = record.service ?? ""
	switch (record.type) {
		case "log": {
			const at = nanosOf(record.time)
			const text = Arr.join(Arr.take(Arr.fromIterable(record.body), START), "")
			return { key: keyOf(at, service, record.trace_id, record.span_id, text), service, at }
		}
		case "span": {
			const at = nanosOf(record.time)
			const { trace_id, span_id, parent_span_id, name } = record
			// In nanoseconds, as Maple stores it.
			const length = Num.round(Num.multiply(record.duration_ms, 1_000_000), 0)
			return { key: keyOf(at, service, trace_id, span_id, parent_span_id, name, length), service, at }
		}
		case "metric": {
			const at = nanosOf(record.time)
			return { key: keyOf(at, service, record.name, record.kind, record.value), service, at }
		}
		case "event": {
			const at = nanosOf(record.time)
			const { name, user_id, anonymous_id, session_id } = record
			return { key: keyOf(at, name, user_id, anonymous_id, session_id), service, at }
		}
		case "issue":
			return { key: record.source_id, service, at: 0n }
	}
}

/** What the runner sent for a day, one row at a time from the files that passed the recorder. */
const sentRows = ({ tool: name, signal, day }: Day) =>
	Arr.flatMap([...uploads], ([key, body]) =>
		key.startsWith(`${name} ${signal} ${day} `)
			? Arr.map(
					Arr.filter(body.split("\n"), (line) => line !== ""),
					rowOf,
				)
			: [],
	)

const text = (value: string) => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`
const PAGE = 20_000
const warehouse = async (sql: string): Promise<ReadonlyArray<Record<string, unknown>>> => {
	const response = await fetch(`${WAREHOUSE.url}/v0/sql`, {
		method: "POST",
		headers: { authorization: `Bearer ${WAREHOUSE.token}`, "content-type": "text/plain" },
		body: `${sql} FORMAT JSON`,
	})
	if (!response.ok) throw new Error(`The warehouse answered ${response.status}: ${await response.text()}`)
	const answer: { data: ReadonlyArray<Record<string, unknown>> } = await response.json()
	return answer.data
}

const metricTable = (table: string, kind: string) => ({
	table,
	time: "TimeUnix",
	attributes: "ResourceAttributes",
	columns: `ServiceName AS service, MetricName AS name, '${kind}' AS kind, Value AS value`,
})
/** The tables a signal is in, with the columns that make up a row's key, in the order of `rowOf`. */
const TABLES = {
	logs: [
		{
			table: "logs",
			time: "Timestamp",
			attributes: "ResourceAttributes",
			columns: `ServiceName AS service, TraceId AS trace, SpanId AS span, substringUTF8(Body, 1, ${START}) AS body`,
		},
	],
	traces: [
		{
			table: "traces",
			time: "Timestamp",
			attributes: "ResourceAttributes",
			columns:
				"ServiceName AS service, TraceId AS trace, SpanId AS span, ParentSpanId AS parent, SpanName AS name, Duration AS length",
		},
	],
	metrics: [metricTable("metrics_sum", "counter"), metricTable("metrics_gauge", "gauge")],
	events: [
		{
			table: "product_events",
			time: "Timestamp",
			attributes: "Attributes",
			columns: "EventName AS name, UserId AS user, VisitorId AS visitor, SessionId AS session",
		},
	],
} as const

/** What Maple has for a day, read past Maple's own queries. */
const storedRows = async (
	migration: string,
	{ tool: name, signal, day }: Day,
): Promise<ReadonlyArray<string>> => {
	if (signal === "issues") return []
	const keys: Array<string> = []
	for (const { table, time, attributes, columns } of TABLES[signal]) {
		for (let from = 0; ; from += PAGE) {
			const rows = await warehouse(
				`SELECT toString(toUnixTimestamp64Nano(${time})) AS at, ${columns} FROM ${table}` +
					` WHERE ${time} >= toDateTime(${text(`${day} 00:00:00`)}, 'UTC') AND ${time} < toDateTime(${text(`${day} 00:00:00`)}, 'UTC') + INTERVAL 1 DAY` +
					` AND ${attributes}['maple.migration.id'] = ${text(migration)} AND ${attributes}['maple.migration.tool'] = ${text(name)}` +
					` ORDER BY ALL LIMIT ${PAGE} OFFSET ${from}`,
			)
			for (const row of rows)
				keys.push(keyOf(...(Object.values(row) as ReadonlyArray<string | number>)))
			if (rows.length < PAGE) break
		}
	}
	return keys
}

const tally = (keys: ReadonlyArray<string>) => {
	const counts = new Map<string, number>()
	for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
	return counts
}
/** Rows of `left` that `right` does not have, or has fewer times. */
const without = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) => {
	const other = tally(right)
	return Arr.flatMap(Arr.fromIterable(tally(left)), ([key, count]) => {
		const more = count - (other.get(key) ?? 0)
		return more > 0 ? Arr.replicate(key, more) : []
	})
}

interface Compared extends Day {
	readonly old: number | null
	readonly sent: number
	readonly afterLive: number
	readonly expected: number
	readonly maple: number
	readonly missing: ReadonlyArray<string>
	readonly tooMany: ReadonlyArray<string>
	readonly counted: number | null
}

const compareDays = async (migration: string, live: Live) => {
	const days: ReadonlyArray<Day & { source_records: string | null; maple_records: string | null }> =
		await db`SELECT tool, signal, day, source_records, maple_records FROM migration_days
			WHERE migration_id = ${migration} ORDER BY tool, signal, day`
	const firstOfAll = Math.min(...live.values())
	const isAfterLive = (signal: MigrationFileSignal, row: Row) => {
		// Data of a service that did not switch, or without a name, ends where the first one switched.
		const end = live.get(row.service) ?? firstOfAll
		return signal !== "issues" && row.at >= BigInt(end) * NANOS
	}
	const compared: Array<Compared> = []
	for (const { source_records, maple_records, ...day } of days) {
		const sent = sentRows(day)
		const expected = Arr.map(
			Arr.filter(sent, (row) => !isAfterLive(day.signal, row)),
			(row) => row.key,
		)
		const stored =
			day.signal === "issues"
				? await storedIssues(migration, day.tool)
				: await storedRows(migration, day)
		compared.push({
			...day,
			old: source_records === null ? null : Number(source_records),
			sent: sent.length,
			afterLive: sent.length - expected.length,
			expected: expected.length,
			maple: stored.length,
			missing: without(expected, stored),
			tooMany: without(stored, expected),
			counted: maple_records === null ? null : Number(maple_records),
		})
	}
	return compared
}

/** Issues are in Postgres: two of the old tool can become one in Maple, which then names both. */
const storedIssues = async (migration: string, name: string): Promise<ReadonlyArray<string>> => {
	const rows: ReadonlyArray<{ id: string }> = await db`
		SELECT ref->>'sourceId' AS id FROM error_issues, jsonb_array_elements(source_ref_json->'imports') AS ref
		WHERE source_ref_json ? 'imports' AND ref->>'migrationId' = ${migration} AND ref->>'tool' = ${name}`
	return Arr.map(rows, (row) => row.id)
}

// -------------------------------------------------------------------------------------------- steps

const connect = async () => {
	const login = await api<{ token: string }>("POST", "/api/auth/login", { password: PASSWORD })
	session = login.token
	const { migration: open } = await api<{ migration: V2Migration | null }>("GET", "/v2/migrations/current")
	if (open !== null && open.finished_at === null && open.stopped_at === null) {
		await api("PATCH", `/v2/migrations/${open.id}`, { end: "stop" })
	}
	const { code } = await api<{ code: string }>("POST", "/v2/migrations")
	await expectStep("waiting_for_agent")
	await afterStep("started")
	const through = await recorder()
	await agent("connect", code, "--api", through)
	const again = await repo.run(["connect", code, "--api", through], env)
	verify("the code works once", again.code === 5, again.output)
	await tool("get_migration", { agent: "migration-e2e" })
	await expectStep("answer_questions")
	await tool("update_migration", { scope: "both" })
	await expectStep("finding_tools")
	await afterStep("connected")
	return storedId()
}
type Live = ReadonlyMap<string, number>
/** The id of the migration that was just started, as the tables and the imported rows have it. */
const storedId = async () => {
	const [row]: ReadonlyArray<{ id: string }> =
		await db`SELECT id FROM migrations WHERE stopped_at IS NULL AND finished_at IS NULL ORDER BY created_at DESC LIMIT 1`
	if (row === undefined) throw new Error("The migration is not in the database.")
	return row.id
}

const read = async () => {
	await tool("report_migration_tools", {
		tools: Arr.map(adapters, (name) => ({ tool: name, name, state: "found" })),
	})
	await agent("check", ...flags)
	await agent("inventory", ...flags)
	const sample = await agent("sample", ...flags)
	if (Object.keys(names).length === 0) {
		const found = Arr.flatMap([...sample.matchAll(/^  services: (.+)$/gm)], ([, list = ""]) =>
			list.split(", "),
		)
		// Two are enough to see the cut, and one that is late.
		rename(Arr.take(Arr.dedupe(found), liveAts.length))
	}
	const live: Live = new Map(Arr.zip(Arr.dedupe(Object.values(names)), liveAts))
	if (live.size === 0) throw new Error(`The samples name no service:\n${sample}`)
	await tool("report_migration_services", {
		services: Arr.map([...live], ([service]) => ({ service, tools: adapters })),
	})
	await afterStep("read")
	await tool("report_migration_tools", { tools: [], finished: true })
	await expectStep("preparing_pull_request")
	return live
}

const mergePullRequest = async (migration: string) => {
	const selected = Object.fromEntries(
		Arr.map(MIGRATION_HISTORY_SIGNALS, (signal) => [signal, Number(options.days)]),
	)
	await api("PATCH", `/v2/migrations/${(await migrationNow()).id}`, { history_selection: selected })
	const report = (state: string) =>
		tool("report_migration_pull_request", {
			url: "https://github.com/acme/shop/pull/1",
			purpose: "send",
			state,
			title: "Send telemetry to Maple",
		})
	await report("open")
	await expectStep("merge_pull_request")
	await afterStep("pull-request")
	// Maple looks for live data from here on. The services switched hours ago, so the pull request is older,
	// and the migration older still: what a service sent before its migration began is no switch. The second
	// migration stays the newer one.
	const openedAt = firstLiveAt - HOUR
	const startedAt = openedAt - (round === "" ? HOUR : HOUR / 2)
	await db`UPDATE migration_pull_requests SET created_at = ${new Date(openedAt)} WHERE migration_id = ${migration}`
	await db`UPDATE migrations SET created_at = ${new Date(startedAt)} WHERE id = ${migration}`
	await report("merged")
	await expectStep("waiting_for_data")
	// Maple looks back days only once after a merge, and may do so before the live data is sent. A merge
	// that is still ahead makes every look the first one.
	await db`UPDATE migration_pull_requests SET state_changed_at = ${new Date(now + HOUR)} WHERE migration_id = ${migration}`
	await afterStep("merged")
}

/** Sends what these services send since their switch, and waits until Maple has seen it. */
const goLive = async (live: Live) => {
	const key = /maple_pk_[\w-]+/.exec(await tool("get_ingest_setup", {}))?.[0]
	if (key === undefined) throw new Error("get_ingest_setup named no public key")
	await sendLive(live, key)
	await seeLive(live)
}
const seeLive = async (live: Live) => {
	const found = await until("live data is found", 10, async () => {
		const { services } = await migrationNow()
		const moving = services.filter((service) => live.has(service.name))
		return moving.length === live.size && moving.every((service) => service.live_since !== null)
			? moving
			: null
	})
	for (const service of found) {
		const at = new Date(live.get(service.name) ?? 0).toISOString()
		verify(
			`${service.name} is live since ${at}`,
			new Date(service.live_since ?? 0).toISOString() === at,
			service.live_since ?? "",
		)
	}
	await startImport()
	await expectStep("uploading", "importing")
}

/** What a person presses between the live data and the import. Nothing the second time. */
const startImport = async () => {
	const { id, next_step, import_approved_at } = await migrationNow()
	if (import_approved_at !== null) return
	if (next_step.code !== "choose_history") {
		await expectStep("services_going_live", "service_silent")
		await api("PATCH", `/v2/migrations/${id}`, { continue_to_history: true })
	}
	await expectStep("choose_history")
	const early = await agent("upload", ...flags)
	verify("the runner waits for the start", early.includes("has not started the import"), early)
	await api("PATCH", `/v2/migrations/${id}`, { import: "start" })
}

const uploadAll = ["upload", ...flags, "--wait", "--every", "10"]
const expectUploaded = (ran: Awaited<ReturnType<typeof repo.run>>) => {
	verify("upload --wait ends by itself", ran.code === 0 && ran.output.includes("complete:"), ran.output)
	verify("the old tools count what was read", !ran.output.includes("DIFFERS"), ran.output)
}
const untilImported = (migration: string) =>
	until("the import is done", 40, async () => {
		const { importState, error } = await stateOf(migration)
		if (importState === "failed") throw new Error(`The import failed: ${error}`)
		const { next_step } = await migrationNow()
		return importState === "done" && next_step.code !== "importing" ? true : null
	})

const importHistory = async (migration: string) => {
	// Killed with an upload under way: Maple has the file, the runner never hears of it.
	const kill = new AbortController()
	let left = 2
	onUpload = () => {
		left -= 1
		if (left > 0) return undefined
		kill.abort()
		return new Response("{}", { status: 503 })
	}
	const killed = await repo.run(uploadAll, env, kill.signal)
	onUpload = () => undefined
	verify("the runner was killed in the middle", killed.code === null, killed.output)

	const running = repo.run(uploadAll, env)
	if (options["after-step"] !== undefined) {
		const busy = await until("a file is half imported", 20, async () => {
			const [file]: ReadonlyArray<unknown> = await db`SELECT 1 FROM migration_files
				WHERE migration_id = ${migration} AND state = 'importing' AND imported_batches > 0`
			const { importState } = await stateOf(migration)
			return file === undefined && importState !== "done" ? null : { isHalf: file !== undefined }
		})
		if (busy.isHalf) await afterStep("half-imported")
		// Only this fake is sure to have a file with many batches.
		else if (options.fake && adapters.includes("signoz"))
			verify("a file was seen half imported", false, "The import was done first.")
		else say("  skipped half-imported: no file was seen in the middle of its import")
	}
	expectUploaded(await running)
	await untilImported(migration)
}

/** A service that goes live after the import was done adds the days until its switch. */
const goLiveLate = async (migration: string, late: Live) => {
	await expectStep("service_silent")
	await afterStep("service-silent")
	await goLive(late)
	expectUploaded(await repo.run(uploadAll, env))
	await untilImported(migration)
	await waitForLastDay(migration, late)
}

/** Had the late service switched just now, the old tool's last day would still be open. */
const waitForLastDay = async (migration: string, late: Live) => {
	const liveNow = Date.now()
	const setLive = (service: string, at: number) =>
		db`UPDATE migration_services SET live_since = jsonb_build_object('logs', ${at}::bigint, 'traces', ${at}::bigint, 'metrics', ${at}::bigint)
			WHERE migration_id = ${migration} AND service = ${service}`
	for (const service of late.keys()) await setLive(service, liveNow)
	await expectStep("waiting_for_last_day")
	const { until: sendableAt } = (await migrationNow()).next_step
	verify(
		"the last day can be sent an hour after the switch",
		new Date(sendableAt ?? 0).getTime() === liveNow + MIGRATION_LATE_RECORDS_MS,
		String(sendableAt),
	)
	const output = await agent("upload", ...flags)
	verify("the runner waits for it", output.includes("waiting:"), output)
	await afterStep("last-day")
	for (const [service, at] of late) await setLive(service, at)
}

const stateOf = async (migration: string) => {
	const [row]: ReadonlyArray<{ import_state: string; import_error: string | null }> =
		await db`SELECT import_state, import_error FROM migrations WHERE id = ${migration}`
	return { importState: row?.import_state, error: row?.import_error }
}

const compare = async (migration: string, live: Live) => {
	// Rows are stored a moment after the gateway answered, and Maple counts them 5 minutes later.
	await until("Maple has counted every day", 30, async () => {
		const [row]: ReadonlyArray<{ open: string }> = await db`SELECT count(*) AS open FROM migration_days
			WHERE migration_id = ${migration} AND signal <> 'issues' AND parts IS NOT NULL AND maple_records IS NULL`
		return row?.open === "0" ? true : null
	})
	const days = await compareDays(migration, live)
	const table = Arr.map(days, (day) => ({
		tool: day.tool,
		signal: day.signal,
		day: day.day,
		"old tool": day.old ?? "unknown",
		sent: day.sent,
		"after live": day.afterLive,
		Maple: day.maple,
		missing: day.missing.length,
		"too many": day.tooMany.length,
		"Maple's count": day.counted ?? "",
	}))
	console.table(table)
	for (const day of days) {
		if (day.missing.length === 0 && day.tooMany.length === 0) continue
		say(`  ${day.tool} ${day.signal} ${day.day} missing ${day.missing[0]} too many ${day.tooMany[0]}`)
	}
	verify(
		"every row is in Maple once, up to the switch",
		days.every((day) => day.missing.length === 0 && day.tooMany.length === 0),
	)
	verify(
		"something was left out after the switch",
		days.some((day) => day.afterLive > 0),
	)
	verify(
		"Maple counts the same",
		days.every((day) => day.signal === "issues" || day.counted === day.maple),
	)
	for (const { table: name, attributes } of Arr.flatten(Object.values(TABLES))) {
		const rows = await warehouse(
			`SELECT ${attributes}['maple.migration.id'] != '' AS imported, groupUniqArray(RetentionDays) AS kept FROM ${name}` +
				` WHERE ${attributes}['maple.migration.id'] IN ('', ${text(migration)}) GROUP BY imported`,
		)
		// Not every tool has every signal. That no row is missing was checked above.
		if (!rows.some((row) => row.imported === 1)) {
			say(`  skipped ${name}: nothing was imported there, so there is no retention to compare`)
			continue
		}
		const kept = Arr.dedupe(Arr.map(rows, (row) => JSON.stringify(row.kept)))
		verify(
			`${name}: imported rows are kept as long as live ones`,
			rows.length === 2 && kept.length === 1,
			JSON.stringify(rows),
		)
	}
}

/** The object's id from the answer of the tool that made it. */
const idIn = (answer: string) => {
	const id = /^ID: (\S+)$/m.exec(answer)?.[1]
	if (id === undefined) throw new Error(`No id in: ${answer}`)
	return id
}

const check = async (migration: string, live: Live) => {
	// What has no history waits for a day of live data. It is not worth a day here, so the switch moves back by one.
	const earlier = (signal: string) =>
		db`(live_since->>${signal})::bigint - ${MIGRATION_CHECK_AFTER_MS}::bigint`
	await db`UPDATE migration_services SET live_since = jsonb_build_object(
		'logs', ${earlier("logs")}, 'traces', ${earlier("traces")}, 'metrics', ${earlier("metrics")})
		WHERE migration_id = ${migration}`
	// The history would now begin a day earlier too, with a day nobody sent.
	await db`UPDATE migration_tools SET signals = (
		SELECT coalesce(jsonb_agg(signal || jsonb_build_object(
			'days', least((signal->>'days')::int, ${Number(options.days)}::int) - 1)), '[]')
		FROM jsonb_array_elements(signals) AS signal) WHERE migration_id = ${migration}`
	await expectStep("start_check")

	const service = [...live.keys()][0] ?? ""
	const to = Math.floor(now / HOUR) * HOUR
	const time = (at: number) => new Date(at).toISOString().slice(0, 19).replace("T", " ")
	// As far back as both tools hold the traces: their history, else the live data of every service.
	const { history, services } = await migrationNow()
	const traces = history.find((row) => row.signal === "traces" && row.days > 0)
	const liveSince = Math.max(...services.map((row) => (row.skipped ? 0 : Date.parse(row.live_since ?? ""))))
	const sharedSince = traces?.from_day == null ? liveSince : Date.parse(traces.from_day)
	const since = Math.max(to - MIGRATION_CHECK_DAYS * 24 * HOUR, Math.ceil(sharedSince / HOUR) * HOUR)
	const period = { from: time(since), to: time(to) }
	const requestsSince = async (from: number) => {
		const [spans] = await warehouse(
			`SELECT toUInt32(count()) AS requests FROM traces WHERE ServiceName = ${text(service)}` +
				` AND Timestamp >= toDateTime(${text(time(from))}, 'UTC') AND Timestamp < toDateTime(${text(period.to)}, 'UTC')`,
		)
		return Number(spans?.requests)
	}
	const requests = await requestsSince(since)
	const lastHour = await requestsSince(to - HOUR)
	const dashboard = idIn(
		await tool("create_dashboard", {
			name: "Migration e2e",
			time_range: "24h",
			widgets: JSON.stringify([
				{ title: "Requests", visualization: "chart", source: "traces", metric: "count", service },
			]),
		}),
	)
	deleteAtEnd(`/v2/dashboards/${dashboard}`)
	// A person connects where alerts go, the agent can't.
	const destination = await api<{ id: string }>("POST", "/v2/alerts/destinations", {
		type: "webhook",
		name: `Migration e2e ${hex(3)}`,
		url: "https://example.com/hook",
		enabled: true,
	})
	deleteAtEnd(`/v2/alerts/destinations/${destination.id}`)
	const alert = idIn(
		await tool("create_alert_rule", {
			name: `Migration e2e ${hex(3)}`,
			destination_ids: [destination.id],
			template: "slow_p95",
			threshold: 60_000,
			services: [service],
			enabled: false,
		}),
	)
	deleteAtEnd(`/v2/alerts/rules/${alert}`)
	const [name = ""] = adapters
	const items = [
		{ kind: "dashboard", source_id: "e2e:matches", maple_id: dashboard, expected: requests },
		{ kind: "dashboard", source_id: "e2e:differs", maple_id: dashboard, expected: requests * 2 },
		{ kind: "alert", source_id: "e2e:alert", maple_id: alert, expected: 0 },
	]
	await tool("link_migration_items", {
		items: Arr.map(items, ({ expected: _, ...item }) => ({
			...item,
			tool: name,
			name: item.source_id,
			state: "created",
		})),
	})
	for (const { kind, source_id, expected } of items) {
		const answer = await tool("compare_migration_item", {
			tool: name,
			kind,
			source_id,
			...period,
			expected: [{ name: kind === "alert" ? "fired" : "Requests", value: expected }],
			...(kind === "dashboard" && { expected_last_hour: [{ name: "Requests", value: lastHour }] }),
		})
		const wanted = source_id === "e2e:differs" ? "differs from its original" : "matches its original"
		verify(`${source_id} is compared`, answer.includes(wanted), answer)
	}
	await expectStep("checking")
	await afterStep("compared")
	await tool("finish_migration_check", { summary: "One dashboard differs" })
	await expectStep("turn_on_alerts")
	await afterStep("check-finished")

	const { id } = await migrationNow()
	const listed = await api<{ data: ReadonlyArray<V2MigrationItem> }>(
		"GET",
		`/v2/migrations/${id}/items?check_state=differs`,
	)
	verify("one item differs", listed.data.length === 1 && listed.data[0]?.source_id === "e2e:differs")
	await api("PATCH", `/v2/migrations/${id}`, {
		accept_items: Arr.map(listed.data, (item) => ({ id: item.id, checked_at: item.check?.checked_at })),
	})
	const { item_counts } = await migrationNow()
	verify(
		"the difference is accepted",
		item_counts.some((count) => count.kind === "dashboard" && count.accepted === 1),
	)
	await api("POST", `/v2/migrations/${id}/alerts/enable`, {})
	const [rule]: ReadonlyArray<{ enabled: boolean }> =
		await db`SELECT enabled FROM alert_rules WHERE id = ${alert}`
	verify("the alert is on", rule?.enabled === true)
	if ((await migrationNow()).next_step.code === "review_check") {
		await api("PATCH", `/v2/migrations/${id}`, { finish_review: true })
	}
	await expectStep("offer_removal")
	await afterStep("alerts-on")

	await api("PATCH", `/v2/migrations/${id}`, { end: "finish" })
	await expectStep("finished")
	const refused = await repo.run(["tool", "get_migration"], env)
	verify("the agent's key ends with the migration", refused.code === 5, refused.output)
	await afterStep("finished")
}

/** The same tools again, right after the first migration: Maple has all of it. */
const migrateAgain = async () => {
	const issues = async () => {
		const [row]: ReadonlyArray<{ count: string }> =
			await db`SELECT count(*) AS count FROM error_issues WHERE source_ref_json ? 'imports'`
		return row?.count
	}
	const issuesBefore = await issues()
	uploads.clear()
	const migration = await connect()
	const live = await read()
	await mergePullRequest(migration)
	await seeLive(live)
	expectUploaded(await repo.run(uploadAll, env))
	await untilImported(migration)
	await afterStep("imported")
	const files: ReadonlyArray<{
		tool: string
		signal: string
		imported: string
		cut: string
		sent: string
	}> =
		await db`SELECT tool, signal, sum(records) AS sent, sum(cut_records) AS cut, sum(imported_records) AS imported
			FROM migration_files WHERE migration_id = ${migration} AND signal <> 'issues'
			GROUP BY tool, signal ORDER BY tool, signal`
	console.table(files)
	verify(
		"nothing is imported a second time",
		files.length > 0 && files.every((file) => file.imported === "0" && file.cut === file.sent),
	)
	verify("the issues are still there once", (await issues()) === issuesBefore)
	await api("PATCH", `/v2/migrations/${(await migrationNow()).id}`, { end: "stop" })
}

try {
	await setUpOldTools()
	const migration = await step("1. Start and connect", connect)
	// Maple would leave out the days the last run imported.
	await db`UPDATE migration_files SET imported_records = 0 WHERE org_id = (SELECT org_id FROM migrations WHERE id = ${migration})`
	const live = await step("2. Read the old tools", read)
	const inTime: Live = new Map([...live].slice(0, 2))
	const late: Live = new Map([...live].slice(2))
	await step("3. Merge the pull request, services go live", async () => {
		await mergePullRequest(migration)
		await goLive(inTime)
		await afterStep("live")
	})
	await step("4. Upload and import", () => importHistory(migration))
	if (late.size > 0) await step("5. A late service goes live", () => goLiveLate(migration, late))
	// The assigned times of one or two services are old enough already.
	await expectStep("waiting_to_check", "start_check")
	await afterStep("imported")
	await step("6. Compare every row", () => compare(migration, live))
	await step("7. Compare dashboards and alerts, finish", () => check(migration, live))
	round = "again-"
	await step("8. Migrate the same tools again", migrateAgain)
} finally {
	for (const cleanUp of cleanUps) {
		try {
			await cleanUp()
		} catch (error) {
			say(`Could not clean up: ${String(error)}`)
		}
	}
	await db.end()
}
say(
	failures.length === 0
		? "\nEverything matched."
		: `\n${failures.length} failed:\n${Arr.join(failures, "\n")}`,
)
process.exit(failures.length === 0 ? 0 : 1)
