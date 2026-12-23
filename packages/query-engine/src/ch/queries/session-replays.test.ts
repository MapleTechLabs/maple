import { assert, describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Array as Arr, String as Str, Option } from "effect"
import { compile, compileUnsafe, compileUnionUnsafe } from "@maple-dev/effect-orm/clickhouse"
import {
	sessionReplaysFacetsQuery,
	sessionReplaysListQuery,
	sessionReplayChunkIndexQuery,
	sessionReplayEventsQuery,
	sessionsForTraceQuery,
	sessionTraceSummariesQuery,
} from "./session-replays"
import { OrgId } from "@maple/domain"

const baseParams = { orgId: OrgId.make("org_1") }
const sessionParams = { orgId: OrgId.make("org_1"), sessionId: "sess_1" }
const WINDOW = { startTime: "2026-06-24 04:00:00", endTime: "2026-06-25 06:00:00" }

const UTC_WINDOW = {
	startTime: DateTime.makeUnsafe("2026-06-24T04:00:00Z"),
	endTime: DateTime.makeUnsafe("2026-06-25T06:00:00Z"),
}

// One bar per correlated trace on the session replay timeline. The root span's
// kind + attributes ride along so the UI can render the canonical HTTP label
// (`POST /api/foo`) instead of the raw span name (e.g. `HTTP POST`).

it("sessionTraceSummariesQuery", () => {
	{
		// scopes to org and the requested trace ids
		const q = sessionTraceSummariesQuery({ traceIds: ["t1", "t2"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect.soft(sql).toContain("traces.OrgId = 'org_1'")
		// The trace ids select the spans through the trace_index seek.
		expect
			.soft(sql)
			.toContain(
				"(traces.ServiceName, toStartOfFiveMinutes(traces.Timestamp), traces.TraceId) IN (SELECT",
			)
		expect
			.soft(sql)
			.toMatch(
				/FROM trace_index\s+WHERE trace_index\.OrgId = 'org_1'\s+AND trace_index\.TraceId IN \('t1', 't2'\)\)/,
			)
	}

	// The table is PARTITION BY toDate(Timestamp); the session window prunes the
	// daily partitions an unbounded TraceId-IN scan would otherwise touch.
	{
		// adds the session time window as a partition-pruning predicate when provided
		const q = sessionTraceSummariesQuery({
			traceIds: ["t1"],
			startTime: DateTime.makeUnsafe("2026-06-24T04:00:00Z"),
			endTime: DateTime.makeUnsafe("2026-06-25T06:00:00Z"),
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect.soft(sql).toContain("Timestamp >= '2026-06-24 04:00:00'")
		expect.soft(sql).toContain("Timestamp <= '2026-06-25 06:00:00'")
		// The trace_index lookup takes the same window, or it probes every retained day.
		expect
			.soft(sql)
			.toContain(
				"trace_index.Bucket >= toStartOfFiveMinutes(toDateTime64('2026-06-24 04:00:00.000', 9))",
			)
		expect.soft(sql).toContain("trace_index.Bucket <= toDateTime64('2026-06-25 06:00:00.000', 9)")
	}
})

it("sessionReplayEventsQuery", () => {
	// reads the period default on a cluster without RetentionDays
	const stamped = compileUnsafe(sessionReplayEventsQuery(), sessionParams).sql
	const unstamped = compileUnsafe(sessionReplayEventsQuery({ unstampedPeriods: true }), sessionParams).sql
	expect.soft(stamped).toMatch(/\bRetentionDays AS retentionDays/)
	expect.soft(unstamped).not.toMatch(/\bRetentionDays\b/)
	expect.soft(unstamped).toContain("toUInt16(30) AS retentionDays")

	// bounds the read to a chunk range so a session is fetched in slices
	const q = sessionReplayEventsQuery({ ...UTC_WINDOW, fromChunkSeq: 16, toChunkSeq: 31, limit: 40 })
	const { sql } = compileUnsafe(q, sessionParams)
	expect.soft(sql).toContain("ChunkSeq >= 16")
	expect.soft(sql).toContain("ChunkSeq <= 31")
	expect.soft(sql).toContain("LIMIT 40")
})

describe("sessionReplayChunkIndexQuery", () => {
	it("never reads a column older recordings lack", () => {
		// Deliberately no stored first-event timestamp: a column the deployed
		// cluster lacks fails every read with schema drift (and every insert), so
		// adding one would have broken all replay until a migration landed. The
		// ingest timestamp positions a chunk closely enough to pick it.
		const { sql } = compileUnsafe(sessionReplayChunkIndexQuery(UTC_WINDOW), sessionParams)
		expect(sql).not.toContain("FirstEventMs")
	})
})

describe("sessionsForTraceQuery", () => {
	it("applies deterministic offset pagination while preserving org and time scoping", () => {
		const { sql } = compileUnsafe(sessionsForTraceQuery({ traceId: "trace_1", limit: 21, offset: 20 }), {
			...baseParams,
			...WINDOW,
		})
		expect(sql).toContain("OrgId = 'org_1'")
		expect(sql).toContain("StartTime >= '2026-06-24 04:00:00'")
		expect(sql).toContain("StartTime <= '2026-06-25 06:00:00'")
		expect(sql).toContain("ORDER BY startTime DESC, sessionId DESC")
		expect(sql).toContain("LIMIT 21")
		expect(sql).toContain("OFFSET 20")
	})
})

// identify() identity (migration 0011): UserName / UserEmail / GroupId /
// GroupName. These columns default to '' on sessions recorded before identify()
// existed, so every path here must stay additive — an un-identified session
// selects empty strings rather than dropping out.

describe("session replay identity columns", () => {
	it("matches userSearch against name OR email, case-insensitively", () => {
		const { sql } = compileUnsafe(sessionReplaysListQuery({ userSearch: "ada" }), {
			...baseParams,
			...WINDOW,
		})
		expect(sql).toContain(
			"(session_replays.UserName ILIKE '%ada%' OR session_replays.UserEmail ILIKE '%ada%')",
		)
	})
})

// Guardrail: the default list and the duration-only filter must never touch
// session_events. Active-time filtering joins the per-session activity aggregate
// (the only path that scans the events table).

describe("sessionReplaysListQuery session-time filters", () => {
	it("scopes the activity aggregate's session_events scan to the list window", () => {
		const { sql } = compileUnsafe(sessionReplaysListQuery({ activeTimeMinMs: 1000 }), {
			...baseParams,
			...WINDOW,
		})
		// session_replays filters StartTime; session_events filters Timestamp — both
		// to the same bound, so the join's scan is partition-pruned identically.
		expect(sql).toContain("StartTime >= '2026-06-24 04:00:00'")
		expect(sql).toContain("Timestamp >= '2026-06-24 04:00:00'")
	})
})

// Powers the search_sessions MCP tool's "by what happened inside" filtering.
// Only an event predicate triggers the join; metadata-only filters (including
// the web listReplays path) must never read session_events.

describe("sessionReplaysListQuery event refinement", () => {
	it("chains the event INNER JOIN with the active-time LEFT JOIN", () => {
		const { sql } = compileUnsafe(
			sessionReplaysListQuery({ eventType: "network", activeTimeMinMs: 1000 }),
			{
				...baseParams,
				...WINDOW,
			},
		)
		expect(sql).toContain("ON s.sessionId = e.sessionId")
		expect(sql).toContain("ON s.sessionId = a.sessionId")
		expect(sql).toContain("coalesce(a.activeTimeMs, 0) >= 1000")
	})
})

// Drives the sidebar's histogram and its "> p50" / "> p95" preset chips. These
// ride the facets union's existing {name, count, facetType} shape rather than a
// separate query, so they inherit its filters and its single round-trip.

describe("sessionReplaysFacetsQuery duration distribution", () => {
	it("narrows the distribution by the other facet filters", () => {
		const { sql } = compileUnionUnsafe(sessionReplaysFacetsQuery({ browser: "Chrome" }), {
			...baseParams,
			...WINDOW,
		})
		const durationBranches = Arr.filter(
			Str.split("UNION ALL")(sql),
			(branch) => Str.includes("duration")(branch) && Str.includes("facetType")(branch),
		)
		expect(durationBranches).toHaveLength(3)
		for (const branch of durationBranches) {
			expect(branch).toContain("BrowserName = 'Chrome'")
			expect(branch).toContain("OrgId = 'org_1'")
		}
	})
})

it("sessionReplaysListQuery keyset cursor", () => {
	{
		// walks (StartTime, SessionId) so a tie can't swallow a page boundary
		const { sql } = compileUnsafe(
			sessionReplaysListQuery({
				cursor: { startTime: DateTime.makeUnsafe("2026-09-01T12:00:00Z"), sessionId: "sess_9" },
			}),
			{ ...baseParams, ...WINDOW },
		)
		// The tie-break is a disjunction, not a second AND: rows at the boundary
		// timestamp with a lower id still belong to the next page.
		expect
			.soft(sql)
			.toContain(
				"(session_replays.StartTime < '2026-09-01 12:00:00' OR (session_replays.StartTime = '2026-09-01 12:00:00' AND session_replays.SessionId < 'sess_9'))",
			)
	}
	{
		// falls back to the bare timestamp comparison without a session id
		const { sql } = compileUnsafe(
			sessionReplaysListQuery({ cursor: { startTime: DateTime.makeUnsafe("2026-09-01T12:00:00Z") } }),
			{ ...baseParams, ...WINDOW },
		)
		expect.soft(sql).toContain("StartTime < '2026-09-01 12:00:00'")
		expect.soft(sql).not.toContain("SessionId <")
	}
})

describe("sessionReplaysFacetsQuery header counts", () => {
	it("counts only sessions of the picked length, outside the distribution it is picked from", () => {
		const { sql } = compileUnionUnsafe(sessionReplaysFacetsQuery({ durationMinMs: 60_000 }), {
			...baseParams,
			...WINDOW,
		})
		const branches = Str.split("UNION ALL")(sql)
		const narrowed = Arr.filter(branches, (branch) => Str.includes("durationMs >= 60000")(branch))
		const distribution = Arr.filter(branches, (branch) => Str.includes("'duration")(branch))
		expect(narrowed).toHaveLength(branches.length - distribution.length)
		expect(distribution).toHaveLength(3)
		expect(Arr.intersection(narrowed, distribution)).toEqual([])
	})

	it("scopes every branch to the selected visitor", () => {
		const { sql } = compileUnionUnsafe(sessionReplaysFacetsQuery({ visitorId: "vis_abc" }), {
			...baseParams,
			...WINDOW,
		})
		// VisitorId has no facet branch of its own, so like userId it narrows all
		// thirteen. Left out, the sidebar and header described the whole org while
		// the list beside them showed one browser.
		expect(Str.split("VisitorId = 'vis_abc'")(sql).length - 1).toBe(13)
	})
})

// Rule-based tags decided over each session's finalized row (see session-tags.ts).
// Filtering is a SessionId semi-join, so it rides every list branch unchanged.

describe("session tags", () => {
	const params = { ...baseParams, ...WINDOW }
	const flat = (sql: string) => Str.replace(/\s+/g, " ")(sql)

	it("narrows every other facet branch by the selected tags, but not the tag branch", () => {
		const sql = flat(compileUnionUnsafe(sessionReplaysFacetsQuery({ tags: ["engaged"] }), params).sql)
		const branches = Str.split("UNION ALL")(sql)
		const tagBranch = Option.getOrThrow(
			Arr.findFirst(branches, (branch) => Str.includes("'tag' AS facetType")(branch)),
		)
		expect(tagBranch).not.toContain("WHERE t.quality = 'engaged'")
		// Every other branch, including the hand-written error one, is narrowed by it.
		const narrowed = Arr.filter(branches, (branch) => Str.includes("WHERE t.quality = 'engaged'")(branch))
		expect(narrowed.length).toBe(branches.length - 1)
	})
})

// Rows reach callers through `decodeRows`. A query whose row schema is not
// derived passes rows through untouched, and its timestamps would stay strings
// behind a `DateTime.Utc` type.
describe("session replay rows decode timestamps to DateTime.Utc", () => {
	const listRow = {
		sessionId: "sess_1",
		startTime: "2026-06-24 04:00:00.123000000",
		endTime: null,
		durationMs: null,
		status: "active",
		lastActivityAt: "2026-06-24 04:05:00.000000000",
		userId: "",
		userName: "",
		userEmail: "",
		groupId: "",
		groupName: "",
		visitorId: "v",
		utmSource: "",
		entryPath: "/",
		urlInitial: "https://x.dev/",
		browserName: "Chrome",
		osName: "macOS",
		deviceType: "desktop",
		country: "DE",
		serviceName: "web",
		pageViews: 1,
		clickCount: 0,
		errorCount: 0,
		traceCount: "0",
		recorded: "true",
		quality: "bounce",
		visitorIsNew: 1,
	}

	for (const [name, opts] of [
		["fast path", {}],
		["duration-filtered", { durationMinMs: 1 }],
		["active-time-filtered", { activeTimeMinMs: 1 }],
	] as const) {
		it.effect(`sessionReplaysListQuery (${name})`, () =>
			Effect.gen(function* () {
				const compiled = yield* compile(sessionReplaysListQuery(opts), { ...baseParams, ...WINDOW })
				expect(compiled.rowSchemaSource).toBe("derived")
				const [row] = yield* compiled.decodeRows([listRow])
				assert.isDefined(row)
				expect(DateTime.formatIso(row.startTime)).toBe("2026-06-24T04:00:00.123Z")
				expect(row.endTime).toBeNull()
				expect(row.lastActivityAt && DateTime.formatIso(row.lastActivityAt)).toBe(
					"2026-06-24T04:05:00.000Z",
				)
			}),
		)
	}

	it.effect("sessionsForTraceQuery", () =>
		Effect.gen(function* () {
			const compiled = yield* compile(sessionsForTraceQuery({ traceId: "t1" }), {
				...baseParams,
				...WINDOW,
			})
			expect(compiled.rowSchemaSource).toBe("derived")
			const [row] = yield* compiled.decodeRows([
				{ sessionId: "sess_1", startTime: "2026-06-24 04:00:00.000000000", durationMs: null },
			])
			assert.isDefined(row)
			expect(DateTime.toEpochMillis(row.startTime)).toBe(Date.UTC(2026, 5, 24, 4))
		}),
	)
})
