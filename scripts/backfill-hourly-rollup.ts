#!/usr/bin/env bun
// Backfills an hourly rollup deployed with `BACKFILL skip` on a managed Tinybird workspace: each of
// its views repopulated a day at a time, oldest first, paused between days. Dry run unless
// `--execute`; runbook in docs/warehouse-rollups.md.
import { ceil, floor } from "@maple/math"
import { setTimeout as sleep } from "node:timers/promises"
import { Number as Num, DateTime, Option, Array as Arr, Schema, String as Str } from "effect"

/** Each rollup's views, the source time column their populate condition filters on, and the source's retention. */
const ROLLUPS = {
	user_activity_hourly: {
		sourceDays: 30,
		views: [
			{
				pipe: "user_activity_hourly_traces_mv",
				node: "user_activity_hourly_traces_mv_node",
				column: "Timestamp",
			},
			{
				pipe: "user_activity_hourly_logs_mv",
				node: "user_activity_hourly_logs_mv_node",
				column: "TimestampTime",
			},
		],
	},
} as const

type View = (typeof ROLLUPS)[keyof typeof ROLLUPS]["views"][number]

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const POLL_MS = 5_000
/** How long after an hour ends its source can still receive points stamped in it. */
const LATE_POINTS_MS = Num.multiply(Num.multiply(30, 60), 1_000)
/** The deploy hour and the one before it: late points can be stamped in either. */
const REBUILT_HOURS = 2
const JOB_TIMEOUT_MS = Num.multiply(Num.multiply(60, 60), 1_000)

const fail = (message: string): never => {
	console.error(`✗ ${message}`)
	process.exit(1)
}

const arg = (flag: string): string | undefined => {
	const i = process.argv.indexOf(flag)
	return i === -1 ? undefined : process.argv[Num.increment(i)]
}

const parseInstant = (flag: string, value: string): Date => {
	// An explicit zone: a bare local time would silently shift every chunk.
	if (!/(Z|[+-]\d{2}:\d{2})$/.test(value))
		fail(`${flag} needs an explicit timezone (Z or ±hh:mm): ${value}`)
	const date = DateTime.make(value)
	if (Option.isNone(date)) return fail(`${flag} is not a valid timestamp: ${value}`)
	return DateTime.toDateUtc(date.value)
}

const chTime = (ms: number) =>
	`toDateTime('${Str.slice(0, 19)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))}', 'UTC')`

const host = Str.replace(/\/$/, "")(process.env.TINYBIRD_HOST?.trim() || fail("Missing env TINYBIRD_HOST"))
const token = process.env.TINYBIRD_TOKEN?.trim() || fail("Missing env TINYBIRD_TOKEN")

const isRollup = (name: string): name is keyof typeof ROLLUPS => Object.hasOwn(ROLLUPS, name)
const rollupArg = arg("--rollup") ?? ""
const target = isRollup(rollupArg)
	? rollupArg
	: fail(`--rollup must be one of: ${Arr.join(Object.keys(ROLLUPS), ", ")}`)
const { sourceDays, views } = ROLLUPS[target]

const SqlCount = Schema.Struct({
	data: Schema.Array(Schema.Struct({ n: Schema.Union([Schema.Number, Schema.String]) })),
})
const PopulateJob = Schema.Struct({ job: Schema.Struct({ id: Schema.String, job_url: Schema.String }) })
const DeleteJob = Schema.Struct({ job_url: Schema.String })
const JobStatus = Schema.Struct({ status: Schema.String, error: Schema.optionalKey(Schema.String) })

const tinybird = async <S extends Schema.Decoder<unknown>>(
	schema: S,
	path: string,
	init?: Omit<RequestInit, "headers">,
): Promise<S["Type"]> => {
	const response = await fetch(Str.startsWith("http")(path) ? path : `${host}${path}`, {
		...init,
		headers: { Authorization: `Bearer ${token}` },
	})
	const body = await response.text()
	if (!response.ok)
		fail(`${init?.method ?? "GET"} ${path} → ${response.status}: ${Str.slice(0, 500)(body)}`)
	return Schema.decodeSync(Schema.fromJsonString(schema))(body)
}

/** Rows already in the chunk's hours. */
const storedRows = async (startMs: number, endMs: number): Promise<number> => {
	const sql = `SELECT count() AS n FROM ${target} WHERE Hour >= ${chTime(startMs)} AND Hour < ${chTime(endMs)} FORMAT JSON`
	const result = await tinybird(SqlCount, "/v0/sql", {
		method: "POST",
		body: new URLSearchParams({ q: sql }),
	})
	return Number(result.data[0]?.n ?? 0)
}

const waitForJob = async (jobUrl: string, label: string) => {
	const deadline = Num.sum(DateTime.nowUnsafe().epochMilliseconds, JOB_TIMEOUT_MS)
	while (DateTime.nowUnsafe().epochMilliseconds < deadline) {
		await sleep(POLL_MS)
		const { status, error } = await tinybird(JobStatus, jobUrl)
		if (status === "done") return
		if (status !== "waiting" && status !== "working")
			fail(`${label} ended "${status}"${error ? `: ${error}` : ""}`)
	}
	fail(`${label} still running after ${Num.divideUnsafe(JOB_TIMEOUT_MS, 60_000)} min`)
}

/** Repopulates one view over [startMs, endMs) of its source, appending to the target. */
const populate = async (view: View, startMs: number, endMs: number) => {
	const condition = `${view.column} >= ${chTime(startMs)} AND ${view.column} < ${chTime(endMs)}`
	const { job } = await tinybird(PopulateJob, `/v0/pipes/${view.pipe}/nodes/${view.node}/population`, {
		method: "POST",
		body: new URLSearchParams({ populate_condition: condition, truncate: "false" }),
	})
	await waitForJob(job.job_url, `Populate job ${job.id} on ${view.pipe}`)
}

/** Deletes the target's rows for [startMs, endMs), written by the views, so those hours can be rebuilt whole from the source. */
const deleteHours = async (startMs: number, endMs: number) => {
	const { job_url } = await tinybird(DeleteJob, `/v0/datasources/${target}/delete`, {
		method: "POST",
		body: new URLSearchParams({
			delete_condition: `Hour >= ${chTime(startMs)} AND Hour < ${chTime(endMs)}`,
		}),
	})
	await waitForJob(job_url, `Delete job on ${target}`)
}

const until = parseInstant(
	"--until",
	arg("--until") ?? fail("Missing --until <iso> (when the views went live)"),
)
const untilMs = until.getTime()
const fromMs = Num.multiply(
	floor(
		Num.divideUnsafe(
			parseInstant(
				"--from",
				arg("--from") ??
					DateTime.formatIso(
						DateTime.makeUnsafe(Num.subtract(untilMs, Num.multiply(sourceDays, DAY_MS))),
					),
			).getTime(),
			DAY_MS,
		),
	),
	DAY_MS,
)
if (fromMs >= untilMs) fail("--from must be before --until")
const pauseMs = Num.multiply(Number(arg("--pause-seconds") ?? "60"), 1000)
if (!Number.isFinite(pauseMs) || pauseMs < 0) fail("--pause-seconds must be a non-negative number")
const execute = process.argv.includes("--execute")

/**
 * The hour `--until` falls in and the one before it are rebuilt last and whole: points stamped in
 * them but ingested after the deploy reached the views, so a populate cut at `--until` would count
 * them twice, and their rows would make the day's chunk look already stored. Every hour before
 * them is backfilled in day-sized chunks, oldest first.
 */
const rebuildEndMs = Num.sum(Num.multiply(floor(Num.divideUnsafe(untilMs, HOUR_MS)), HOUR_MS), HOUR_MS)
const boundaryMs = Num.subtract(rebuildEndMs, Num.multiply(REBUILT_HOURS, HOUR_MS))
const chunks = Arr.filter(
	Arr.map(
		Arr.range(0, Num.decrement(ceil(Num.divideUnsafe(Num.subtract(boundaryMs, fromMs), DAY_MS)))),
		(day) => ({
			startMs: Num.sum(fromMs, Num.multiply(day, DAY_MS)),
			endMs: Num.ReducerMin.combine(
				Num.sum(fromMs, Num.multiply(Num.increment(day), DAY_MS)),
				boundaryMs,
			),
		}),
	),
	(chunk) => chunk.endMs > chunk.startMs,
)
/** Late points keep arriving after their hour ends; rebuild those hours only once they have. */
const boundaryReadyMs = Num.sum(rebuildEndMs, LATE_POINTS_MS)
/** The source no longer holds hours older than its retention: deleting them would lose them for good. */
const sourceHoldsBoundary =
	Num.subtract(DateTime.nowUnsafe().epochMilliseconds, boundaryMs) <
	Num.multiply(Num.decrement(sourceDays), DAY_MS)

console.log(`Workspace ${host}`)
console.log(
	`${target}: ${chunks.length} day(s) ${DateTime.formatIso(DateTime.makeUnsafe(fromMs))} → ${DateTime.formatIso(DateTime.makeUnsafe(boundaryMs))}, then ${DateTime.formatIso(DateTime.makeUnsafe(boundaryMs))} → ${DateTime.formatIso(DateTime.makeUnsafe(rebuildEndMs))} rebuilt, ${Num.divideUnsafe(pauseMs, 1000)}s apart (${execute ? "EXECUTE" : "dry run"})\n`,
)
if (execute && DateTime.nowUnsafe().epochMilliseconds < boundaryReadyMs)
	fail(
		`The hours around --until are still receiving points: run after ${DateTime.formatIso(DateTime.makeUnsafe(boundaryReadyMs))}`,
	)
if (!sourceHoldsBoundary)
	fail(
		`${target}'s source keeps ${sourceDays} days: the hours around --until can no longer be rebuilt from it, so nothing is deleted`,
	)

const viewNames = Arr.join(
	Arr.map(views, (view) => view.pipe),
	" and ",
)

for (const chunk of chunks) {
	const label = `${DateTime.formatIso(DateTime.makeUnsafe(chunk.startMs))} → ${DateTime.formatIso(DateTime.makeUnsafe(chunk.endMs))}`
	const stored = await storedRows(chunk.startMs, chunk.endMs)
	if (stored > 0) {
		console.log(`${label}  skip (${stored} rows already stored)`)
		continue
	}
	if (!execute) {
		console.log(`${label}  would populate ${viewNames}`)
		continue
	}
	process.stdout.write(`${label}  populating… `)
	for (const view of views) await populate(view, chunk.startMs, chunk.endMs)
	console.log("done")
	await sleep(pauseMs)
}

const boundaryLabel = `${DateTime.formatIso(DateTime.makeUnsafe(boundaryMs))} → ${DateTime.formatIso(DateTime.makeUnsafe(rebuildEndMs))}`
if (execute) {
	process.stdout.write(`${boundaryLabel}  rebuilding… `)
	await deleteHours(boundaryMs, rebuildEndMs)
	for (const view of views) await populate(view, boundaryMs, rebuildEndMs)
	console.log("done")
} else console.log(`${boundaryLabel}  would delete and repopulate from ${viewNames}`)

console.log(
	execute ? `\n✓ Backfilled ${target} on ${host}` : "\nDry run, nothing written. Re-run with --execute.",
)
