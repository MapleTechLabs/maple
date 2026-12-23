// The replays sidebar's counts beside the list, on chDB: under a Session length filter both must
// describe the same sessions, by the length each one ended with.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Array as Arr, DateTime, Effect, Schema, String as Str } from "effect"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { CH } from "@maple/query-engine"
import type { CompiledQueryInput } from "@maple/query-engine/ch"
import { describeWithChdb } from "./libchdb-test-support"

const HOUR_MS = 3_600_000
/** Anchored to now: the table's TTL drops rows older than its horizon at insert. */
const at = (hoursAgo: number): string =>
	Str.slice(
		0,
		19,
	)(
		Str.replace(
			"T",
			" ",
		)(
			DateTime.formatIso(
				DateTime.makeUnsafe(DateTime.nowUnsafe().epochMilliseconds - hoursAgo * HOUR_MS),
			),
		),
	)
const params = { orgId: "org_1", startTime: at(12), endTime: at(0) }

let root: string | undefined
let db: Chdb

const decodeLines = Schema.decodeUnknownSync(Schema.Array(Schema.Record(Schema.String, Schema.Unknown)))
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))

const run = <T>(compiled: CompiledQueryInput<T>): Promise<ReadonlyArray<T>> =>
	Effect.runPromise(
		Effect.gen(function* () {
			const query = Effect.isEffect(compiled) ? yield* compiled : compiled
			const lines = Arr.filter(
				Str.split("\n")(db.query(Str.replace(/FORMAT JSON\s*$/, "")(query.sql), "JSONEachRow")),
				Str.isNonEmpty,
			)
			return yield* query.decodeRows(decodeLines(Arr.map(lines, (line) => decodeJson(line))))
		}),
	)

const read = async (bounds: { readonly durationMinMs?: number; readonly durationMaxMs?: number }) => {
	const [list, facets] = await Promise.all([
		run(CH.compile(CH.sessionReplaysListQuery(bounds), params)),
		run(CH.compileUnion(CH.sessionReplaysFacetsQuery(bounds), params)),
	])
	const counted = (facetType: string) =>
		Arr.filter(facets, (row) => row.facetType === facetType && row.count > 0)
	return {
		listed: Arr.map(list, (row) => row.sessionId).sort(),
		total: Arr.reduce(counted("total"), 0, (sum, row) => sum + row.count),
		browsers: Arr.map(counted("browser"), (row) => row.name).sort(),
		buckets: Arr.reduce(counted("durationBucket"), 0, (sum, row) => sum + row.count),
	}
}

describeWithChdb("replay counts under a session length filter", () => {
	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-replay-length-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		// Each version its own insert, as heartbeats arrive: rows of one insert would be merged.
		Arr.forEach(
			[
				["short", 1, "10000", "Firefox"],
				["long", 1, "20000", "Chrome"],
				["long", 2, "300000", "Chrome"],
				["live", 1, "NULL", "Safari"],
			] as const,
			([id, version, durationMs, browser]) =>
				db.exec(
					`INSERT INTO session_replays (OrgId, SessionId, StartTime, DurationMs, Status, BrowserName, Version) VALUES ('org_1', '${id}', '${at(2)}', ${durationMs}, 'active', '${browser}', ${version})`,
				),
		)
	})

	afterAll(() => {
		db?.close()
		if (root !== undefined) rmSync(root, { recursive: true, force: true })
	})

	test("the totals and option counts describe the listed sessions", async () => {
		expect(await read({})).toMatchObject({ listed: ["live", "long", "short"], total: 3 })
		// "long" passed through 20 seconds on its way to five minutes: only its last length counts.
		const upToThirtySeconds = await read({ durationMaxMs: 30_000 })
		expect(upToThirtySeconds).toMatchObject({ listed: ["short"], total: 1, browsers: ["Firefox"] })
		const overAMinute = await read({ durationMinMs: 60_000 })
		expect(overAMinute).toMatchObject({ listed: ["long"], total: 1, browsers: ["Chrome"] })
		// The distribution is what the range is picked from, so it keeps every session.
		expect(overAMinute.buckets).toBe((await read({})).buckets)
	})
})
