/**
 * error_detail, find_errors and list_error_issues end to end through the real handlers, against
 * a fake warehouse (routed by the compiled SQL) and a PGlite database seeded with issues.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Schema, Array as Arr, String as Str } from "effect"
import {
	ErrorDetailOutput,
	FindErrorsOutput,
	ListErrorIncidentsOutput,
	ListErrorIssuesOutput,
} from "@maple/domain/mcp-outputs"
import { executeSql } from "@maple/backend/testing/test-pglite"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "./eval-runtime"
import { installFakeWarehouse, readsTraceSpans, restoreWarehouse, type FixtureRule } from "./fake-warehouse"
import { FIXTURES } from "./utils"

const FINGERPRINT = "13521913963841819692"
const CAUSE_FINGERPRINT = "93079779683878685"
const UNKNOWN_FINGERPRINT = "555"
// Fingerprints with occurrences recorded on no span: one with no trace at all, one beside a trace.
const SPANLESS_FINGERPRINT = "777"
const MIXED_FINGERPRINT = "778"
const ERROR_ISSUE = "3f1c2b8e-9d4a-4c6b-8e2f-1a2b3c4d5e60"
const ALERT_ISSUE = "3f1c2b8e-9d4a-4c6b-8e2f-1a2b3c4d5e61"
const UNKNOWN_ISSUE = "3f1c2b8e-9d4a-4c6b-8e2f-1a2b3c4d5e62"

const summaryRow = {
	occurrences: 16,
	firstSeen: "2026-09-20 08:00:00",
	lastSeen: "2026-09-21 10:00:00",
	errorLabel: "ScrapeAttemptFailed",
	exceptionType: "ScrapeAttemptFailed",
	exceptionMessage: "{}",
	statusMessage: "",
	serviceCount: 1,
	services: ["scraper"],
	noExceptionCount: 0,
	spanlessCount: 0,
}

const traceRow = {
	traceId: "a471ce22b8eee34e016bc27010c04688",
	startTime: "2026-09-21 09:59:00.000",
	durationMicros: 2000,
	spanCount: 4,
	services: ["scraper"],
	rootSpanName: "scrape",
	errorMessage: "",
	errorSpanId: "0e4ce93d7601cb6c",
	errorSpanName: "scrape.attempt",
	errorServiceName: "scraper",
	errorModel: "",
	errorToolName: "",
	errorHttpMethod: "POST",
	errorHttpRoute: "/v1/traces",
	errorHttpStatus: "502",
	errorQueryContext: "",
	errorType: "",
	errorLabel: "ScrapeAttemptFailed",
	exceptionType: "ScrapeAttemptFailed",
	exceptionMessage: "{}",
}

const isErrorEvents = (sql: string) => /\bFROM error_events\b/.test(sql)
const isErrorEventsByTime = (sql: string) => /\bFROM error_events_by_time\b/.test(sql)

const ofFingerprint = (fingerprint: string) => (sql: string) =>
	Str.includes(`toUInt64('${fingerprint}')`)(sql)
const isSpanlessFingerprint = (sql: string) =>
	ofFingerprint(SPANLESS_FINGERPRINT)(sql) || ofFingerprint(MIXED_FINGERPRINT)(sql)

const spanlessOccurrence = (timestamp: string, traceId: string) => ({
	timestamp,
	traceId,
	serviceName: "worker",
	errorLabel: "JobTimeout",
	exceptionType: "JobTimeout",
	exceptionMessage: "job 42 timed out",
})

/** The newest occurrence per fingerprint; a test may add a row for the length of its call. */
const occurrenceRows: Array<Record<string, string>> = [
	{ fingerprintHash: UNKNOWN_FINGERPRINT, traceId: "t-landing", spanId: "s-landing" },
]
/** What a fingerprint whose newest occurrence has no span returns: empty ids. */
const SPANLESS_NEWEST = { fingerprintHash: SPANLESS_FINGERPRINT, traceId: "", spanId: "" }
const withSpanlessNewest = async <A>(run: () => Promise<A>): Promise<A> => {
	occurrenceRows.push(SPANLESS_NEWEST)
	return run().finally(() => {
		occurrenceRows.pop()
	})
}

// First match wins.
const rules: FixtureRule[] = [
	{
		match: (sql) =>
			isErrorEvents(sql) && isSpanlessFingerprint(sql) && Str.includes("noExceptionCount")(sql),
		rows: [{ ...summaryRow, occurrences: 3, services: ["worker"], spanlessCount: 2 }],
	},
	{
		// The read of rows with no span: error_events alone, never the traces join.
		match: (sql) =>
			isSpanlessFingerprint(sql) &&
			Str.includes("toString(error_events.SpanId) = ''")(sql) &&
			!Str.includes("occurrenceSpanId")(sql),
		rows: [
			spanlessOccurrence("2026-09-21 10:00:00", ""),
			spanlessOccurrence("2026-09-21 09:58:00", "4bf92f3577b34da6a3ce929d0e0e4736"),
		],
	},
	// The fixture's last-seen time is fixed, so it falls before the anchored summary window: the
	// read of rows with no span then always runs, and finds none for any other fingerprint.
	{
		match: (sql) =>
			isErrorEvents(sql) &&
			Str.includes("toString(error_events.SpanId) = ''")(sql) &&
			!Str.includes("occurrenceSpanId")(sql) &&
			!Str.includes("noExceptionCount")(sql),
		rows: [],
	},
	// No trace holds the span-less fingerprint; the mixed one has the sampled trace too.
	{
		match: (sql) => ofFingerprint(SPANLESS_FINGERPRINT)(sql) && Str.includes("occurrenceSpanId")(sql),
		rows: [],
	},
	{ match: (sql) => isErrorEvents(sql) && Str.includes("noExceptionCount")(sql), rows: [summaryRow] },
	{ match: (sql) => Str.includes("occurrenceSpanId")(sql), rows: [traceRow] },
	{
		match: (sql) => isErrorEventsByTime(sql) && Str.includes("TraceId IN")(sql),
		rows: [
			{
				fingerprintHash: CAUSE_FINGERPRINT,
				errorLabel: "OtlpIngestError",
				serviceName: "scraper",
				traces: 1,
				count: 1,
			},
		],
	},
	{
		match: (sql) => isErrorEventsByTime(sql) && Str.includes("AS distinctErrorCount")(sql),
		rows: [{ occurrences: 237_000, distinctErrorCount: 40, noExceptionCount: 231_000 }],
	},
	{
		match: (sql) => Str.includes("sampleMessage")(sql),
		rows: [
			{
				fingerprintHash: UNKNOWN_FINGERPRINT,
				errorLabel: "Unknown Error",
				sampleMessage: "",
				count: 22_972,
				affectedServicesCount: 1,
				serviceNames: ["maple-landing"],
				firstSeen: "2026-09-21 00:00:00",
				lastSeen: "2026-09-21 10:00:00",
			},
		],
	},
	{
		match: (sql) => isErrorEvents(sql) && Str.includes("AS spanId")(sql),
		rows: () => occurrenceRows,
	},
	{
		match: (sql) => readsTraceSpans(sql) && Str.includes("AS httpStatus")(sql),
		rows: [
			{
				spanId: "s-landing",
				spanName: "GET /api/org",
				httpMethod: "GET",
				httpRoute: "",
				httpStatus: "404",
			},
		],
	},
	{
		match: (sql) => /\bfrom\s+logs\b/i.test(sql),
		rows: [],
	},
]

let rt: EvalRuntime

const insertIssue = (row: {
	id: string
	kind: string
	fingerprintHash: string
	serviceName: string
	exceptionType: string
	errorLabel: string
	lastSeenAt: string
}) =>
	executeSql(
		rt.testDb,
		`INSERT INTO error_issues (id, org_id, kind, fingerprint_hash, service_name, exception_type,
			exception_message, error_label, top_frame, first_seen_at, last_seen_at, created_at, updated_at)
		 VALUES ($1, $2, $3, $4, $5, $6, '', $7, '', $8, $8, $8, $8)`,
		[
			row.id,
			FIXTURES.orgId,
			row.kind,
			row.fingerprintHash,
			row.serviceName,
			row.exceptionType,
			row.errorLabel,
			row.lastSeenAt,
		],
	)

const insertIncident = (id: string, issueId: string, status: string, reason: string, at: string) =>
	executeSql(
		rt.testDb,
		`INSERT INTO error_incidents (id, org_id, issue_id, status, reason, first_triggered_at,
			last_triggered_at, resolved_at, occurrence_count, created_at, updated_at)
		 VALUES ($1, $2, $3, $4, $5, $6, $6, $7, 3, $6, $6)`,
		[id, FIXTURES.orgId, issueId, status, reason, at, status === "resolved" ? at : null],
	)

const seedIncidents = async () => {
	await insertIncident(
		"7a000000-0000-4000-8000-000000000001",
		ERROR_ISSUE,
		"resolved",
		"first_seen",
		"2026-09-20T10:00:00Z",
	)
	await insertIncident(
		"7a000000-0000-4000-8000-000000000002",
		ERROR_ISSUE,
		"open",
		"regression",
		"2026-09-21T10:00:00Z",
	)
	await insertIncident(
		"7a000000-0000-4000-8000-000000000003",
		ALERT_ISSUE,
		"open",
		"first_seen",
		"2026-09-21T09:00:00Z",
	)
}

const seedIssues = async () => {
	await rt.testDb.pglite.waitReady
	await insertIssue({
		id: ERROR_ISSUE,
		kind: "error",
		fingerprintHash: FINGERPRINT,
		serviceName: "scraper",
		exceptionType: "ScrapeAttemptFailed",
		errorLabel: "ScrapeAttemptFailed",
		lastSeenAt: "2026-09-21T10:00:00Z",
	})
	await insertIssue({
		id: ALERT_ISSUE,
		kind: "alert",
		fingerprintHash: "alert:rule-1:scraper",
		serviceName: "scraper",
		exceptionType: "High error rate",
		errorLabel: "",
		lastSeenAt: "2026-09-21T09:30:00Z",
	})
	await insertIssue({
		id: UNKNOWN_ISSUE,
		kind: "error",
		fingerprintHash: UNKNOWN_FINGERPRINT,
		serviceName: "maple-landing",
		exceptionType: "",
		errorLabel: "Unknown Error",
		lastSeenAt: "2026-09-21T09:00:00Z",
	})
}

beforeAll(async () => {
	installFakeWarehouse(rules)
	rt = makeEvalRuntime()
	await seedIssues()
	await seedIncidents()
})

afterAll(async () => {
	restoreWarehouse()
	await rt.dispose()
})

const call = (name: string, params: unknown) => runToolDirect(rt, name, params)

describe("list_error_incidents", () => {
	it("reads several issues in one call and names the ones without incidents", async () => {
		const result = await call("list_error_incidents", {
			issue_ids: [ERROR_ISSUE, ALERT_ISSUE, UNKNOWN_ISSUE],
		})
		expect(result.isError).toBeUndefined()
		const output = Schema.decodeUnknownSync(ListErrorIncidentsOutput)(result.structuredContent)
		expect(Arr.map(output.incidents, (i) => [i.issueId, i.status])).toEqual([
			[ERROR_ISSUE, "open"],
			[ALERT_ISSUE, "open"],
			[ERROR_ISSUE, "resolved"],
		])
		expect(output.openCount).toBe(2)
		expect(output.issuesWithoutIncidents).toEqual([UNKNOWN_ISSUE])
		expect(markdown(result)).toContain(`No incidents: ${UNKNOWN_ISSUE}`)
	})

	it("cuts at limit and hands over the call for the rest", async () => {
		const result = await call("list_error_incidents", { issue_ids: [ERROR_ISSUE, ALERT_ISSUE], limit: 1 })
		const output = Schema.decodeUnknownSync(ListErrorIncidentsOutput)(result.structuredContent)
		expect(output.incidents).toHaveLength(1)
		expect(output.hasMore).toBe(true)
		// A cut list cannot say which issues have no incident at all.
		expect(output.issuesWithoutIncidents).toBeUndefined()
		expect(markdown(result)).toContain("limit=500")
		// A cut list does not claim its page is the total.
		expect(markdown(result)).toContain("This page: 1 (1 open)")
		expect(markdown(result)).not.toContain("Total:")
	})

	it("limits the org-wide open list too", async () => {
		const output = Schema.decodeUnknownSync(ListErrorIncidentsOutput)(
			(await call("list_error_incidents", { limit: 1 })).structuredContent,
		)
		expect(output.incidents).toHaveLength(1)
		expect(output.hasMore).toBe(true)
	})

	it("refuses a fingerprint in issue_ids, naming the parameter", async () => {
		const text = markdown(await call("list_error_incidents", { issue_ids: [FINGERPRINT, ERROR_ISSUE] }))
		expect(text).toMatch(/^Invalid input \(`issue_ids`\): /)
		expect(text).toContain(FINGERPRINT)
	})

	it("cuts one issue's list at limit too", async () => {
		const output = Schema.decodeUnknownSync(ListErrorIncidentsOutput)(
			(await call("list_error_incidents", { issue_id: ERROR_ISSUE, limit: 1 })).structuredContent,
		)
		expect(output.incidents).toHaveLength(1)
		expect(output.hasMore).toBe(true)
	})

	it("keeps the not-found answer for one unknown issue", async () => {
		const text = markdown(
			await call("list_error_incidents", { issue_id: "3f1c2b8e-9d4a-4c6b-8e2f-0000000000ff" }),
		)
		expect(text).toMatch(/^Invalid input \(`issue_id`\): /)
	})
})

describe("error_detail", () => {
	it("reads fingerprint_hash as fingerprint", async () => {
		const result = await call("error_detail", { fingerprint_hash: FINGERPRINT })
		expect(result.isError).toBeUndefined()
		expect(Schema.decodeUnknownSync(ErrorDetailOutput)(result.structuredContent).fingerprintHash).toBe(
			FINGERPRINT,
		)
	})

	it("explains that a shortened issue id needs the full UUID", async () => {
		for (const [params, parameter] of [
			[{ issue_id: "3f1c2b8e" }, "issue_id"],
			[{ fingerprint: "3f1c2b8e-9d4a" }, "fingerprint"],
		] as const) {
			const text = markdown(await call("error_detail", params))
			expect(text).toMatch(new RegExp(`^Invalid input \\(\`${parameter}\`\\): `))
			expect(text).toContain("looks like the start of an issue id")
			expect(text).toContain("list_error_issues")
		}
	})

	it("opens with a summary, marks the fingerprint's span and names its partner", async () => {
		const result = await call("error_detail", { fingerprint: FINGERPRINT })
		expect(result.isError).toBeUndefined()
		const output = Schema.decodeUnknownSync(ErrorDetailOutput)(result.structuredContent)
		expect(output.anchored).toBe(true)
		expect(output.summary?.occurrences).toBe(16)
		expect(output.related?.[0]?.fingerprintHash).toBe(CAUSE_FINGERPRINT)
		const text = markdown(result)
		expect(text).toContain("Exception: ScrapeAttemptFailed")
		// "{}" is not a message: the render says nothing was recorded instead of `Error: {}`.
		expect(text).toContain("no exception recorded")
		expect(text).not.toContain('"{}"')
		expect(text).toContain("Services: scraper")
		expect(text).toContain("Top routes: POST /v1/traces 502 (1)")
		expect(text).toContain("Error span (this fingerprint): scrape.attempt")
		expect(text).toContain("ending at the last occurrence")
		expect(text).toContain(`\`search_logs service="scraper" severity="ERROR"`)
		expect(text).not.toContain('service=""')
	})

	it("points inspect_span at the failing span with the trace's start", async () => {
		const text = markdown(await call("error_detail", { fingerprint: FINGERPRINT }))
		expect(text).toContain(
			`inspect_span trace_id="${traceRow.traceId}" span_id="${traceRow.errorSpanId}" timestamp="2026-09-21 09:59:00"`,
		)
	})

	it("keeps an explicit window as given", async () => {
		const output = Schema.decodeUnknownSync(ErrorDetailOutput)(
			(
				await call("error_detail", {
					fingerprint: FINGERPRINT,
					start_time: "2026-09-21 00:00:00",
					end_time: "2026-09-21 12:00:00",
				})
			).structuredContent,
		)
		expect(output.anchored).toBeUndefined()
		expect(output.timeRange).toEqual({ start: "2026-09-21 00:00:00", end: "2026-09-21 12:00:00" })
	})

	it("resolves an issue_id to its fingerprint", async () => {
		const result = await call("error_detail", { issue_id: ERROR_ISSUE })
		const output = Schema.decodeUnknownSync(ErrorDetailOutput)(result.structuredContent)
		expect(output.fingerprintHash).toBe(FINGERPRINT)
		expect(output.issueId).toBe(ERROR_ISSUE)
	})

	it("treats an issue UUID passed as fingerprint the same way", async () => {
		const result = await call("error_detail", { fingerprint: ERROR_ISSUE })
		expect(result.isError).toBeUndefined()
		expect(Schema.decodeUnknownSync(ErrorDetailOutput)(result.structuredContent).fingerprintHash).toBe(
			FINGERPRINT,
		)
	})

	it("explains that an alert issue has no sample traces", async () => {
		const text = markdown(await call("error_detail", { issue_id: ALERT_ISSUE }))
		expect(text).toMatch(/^Invalid input \(`issue_id`\): /)
		expect(text).toContain("alert issue")
		expect(text).toContain("list_alert_incidents")
	})

	it("lists occurrences with no span from their error rows when no trace holds them", async () => {
		const result = await call("error_detail", { fingerprint: SPANLESS_FINGERPRINT })
		expect(result.isError).toBeUndefined()
		const output = Schema.decodeUnknownSync(ErrorDetailOutput)(result.structuredContent)
		expect(output.traces).toEqual([])
		expect(output.summary?.occurrences).toBe(3)
		expect(output.spanlessOccurrences).toEqual([
			{
				timestamp: "2026-09-21T10:00:00.000Z",
				serviceName: "worker",
				label: "JobTimeout",
				exceptionType: "JobTimeout",
				message: "job 42 timed out",
			},
			{
				timestamp: "2026-09-21T09:58:00.000Z",
				serviceName: "worker",
				label: "JobTimeout",
				exceptionType: "JobTimeout",
				message: "job 42 timed out",
				traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
			},
		])
		const text = markdown(result)
		expect(text).toContain("Occurrences with no span: 2")
		expect(text).toContain("job 42 timed out")
		expect(text).toContain("4bf92f3577b34da6a3ce929d0e0e4736")
		// No span means no trace link, no failing span and no duration to report.
		expect(text).not.toContain("inspect_span")
		expect(text).not.toContain("inspect_trace")
		expect(text).not.toContain("Duration")
		expect(text).not.toContain("no longer in trace storage, or fell outside this window. Pass")
	})

	it("keeps the sampled trace as it was and adds the occurrences with no span after it", async () => {
		const plain = markdown(await call("error_detail", { fingerprint: FINGERPRINT }))
		const result = await call("error_detail", { fingerprint: MIXED_FINGERPRINT })
		const output = Schema.decodeUnknownSync(ErrorDetailOutput)(result.structuredContent)
		expect(Arr.map(output.traces, (t) => t.traceId)).toEqual([traceRow.traceId])
		expect(output.spanlessOccurrences).toHaveLength(2)
		const text = markdown(result)
		// The trace block is the one a fingerprint with spans only gets, byte for byte.
		const traceBlock = (rendered: string) =>
			Str.trimEnd(
				Arr.headNonEmpty(
					Str.split("Also failing in these traces")(
						Arr.lastNonEmpty(Str.split("Trace 1:")(rendered)),
					),
				),
			)
		expect(traceBlock(plain)).toContain("Error span (this fingerprint): scrape.attempt")
		expect(Str.startsWith(traceBlock(plain))(traceBlock(text))).toBe(true)
		expect(text).toContain("Occurrences with no span: 2")
		expect(text).toContain(`inspect_span trace_id="${traceRow.traceId}"`)
		expect(plain).not.toContain("Occurrences with no span")
	})

	it("asks for one of fingerprint or issue_id", async () => {
		const text = markdown(await call("error_detail", {}))
		expect(text).toContain("`fingerprint`")
		expect(text).toContain("`issue_id`")
	})
})

describe("find_errors", () => {
	it("reports window totals and labels exception-less errors by span", async () => {
		const result = await call("find_errors", {})
		expect(result.isError).toBeUndefined()
		const output = Schema.decodeUnknownSync(FindErrorsOutput)(result.structuredContent)
		expect(output.errors[0]?.label).toBe("GET 404 /api/org")
		expect(output.totals).toEqual({ occurrences: 237_000, fingerprints: 40, noExceptionCount: 231_000 })
		const text = markdown(result)
		expect(text).toContain("Showing 1 of 40 fingerprints, 22,972 of 237,000 error occurrences")
		expect(text).toContain("231,000 occurrences are error spans without an exception")
	})

	it("keeps its span labels when another fingerprint's newest occurrence has no span", async () => {
		const result = await withSpanlessNewest(() => call("find_errors", {}))
		expect(result.isError).toBeUndefined()
		const output = Schema.decodeUnknownSync(FindErrorsOutput)(result.structuredContent)
		expect(output.errors[0]?.label).toBe("GET 404 /api/org")
	})
})

describe("list_error_issues", () => {
	it("is compact by default, reports the true total and relabels Unknown Error", async () => {
		const result = await call("list_error_issues", { limit: 2 })
		expect(result.isError).toBeUndefined()
		const output = Schema.decodeUnknownSync(ListErrorIssuesOutput)(result.structuredContent)
		expect(output.compact).toBe(true)
		expect(output.total).toBe(2)
		expect(output.totalMatching).toBe(3)
		expect(output.nextCursor).toBeDefined()
		const text = markdown(result)
		expect(text).toContain("Showing 2 of 3 issues")
		expect(text).toContain("cursor=")
		expect(text).not.toContain("Holder")

		const next = await call("list_error_issues", { limit: 2, cursor: output.nextCursor })
		const page2 = Schema.decodeUnknownSync(ListErrorIssuesOutput)(next.structuredContent)
		expect(page2.total).toBe(1)
		expect(page2.nextCursor).toBeUndefined()
		expect(page2.issues[0]?.errorLabel).toBe("GET 404 /api/org")
	})

	it("keeps its span labels when another fingerprint's newest occurrence has no span", async () => {
		const result = await withSpanlessNewest(() => call("list_error_issues", { search: "landing" }))
		expect(result.isError).toBeUndefined()
		const output = Schema.decodeUnknownSync(ListErrorIssuesOutput)(result.structuredContent)
		expect(Arr.map(output.issues, (i) => i.errorLabel)).toEqual(["GET 404 /api/org"])
	})

	it("filters by exception_type and search", async () => {
		const byType = Schema.decodeUnknownSync(ListErrorIssuesOutput)(
			(await call("list_error_issues", { exception_type: "ScrapeAttemptFailed" })).structuredContent,
		)
		expect(Arr.map(byType.issues, (i) => i.id)).toEqual([ERROR_ISSUE])
		const bySearch = Schema.decodeUnknownSync(ListErrorIssuesOutput)(
			(await call("list_error_issues", { search: "landing" })).structuredContent,
		)
		expect(Arr.map(bySearch.issues, (i) => i.id)).toEqual([UNKNOWN_ISSUE])
	})

	it("rejects a cursor it did not issue", async () => {
		const text = markdown(await call("list_error_issues", { cursor: "not-a-cursor" }))
		expect(text).toMatch(/^Invalid input \(`cursor`\): /)
	})

	it("returns the wide rows on compact=false", async () => {
		const result = await call("list_error_issues", { compact: false })
		expect(markdown(result)).toContain("Holder")
	})
})
