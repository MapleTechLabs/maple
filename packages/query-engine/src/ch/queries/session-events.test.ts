import { describe, expect, it } from "@effect/vitest"

import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { sessionActivityQuery, sessionEventMatchQuery, sessionTranscriptQuery } from "./session-events"
import { OrgId } from "@maple/domain"

const sessionParams = { orgId: OrgId.make("org_1"), sessionId: "sess_1" }

// Active/idle time from gaps between distilled events: a lagInFrame window
// measures each event's gap to its predecessor, then sumIf splits the gaps at
// the idle threshold. One row per session.

describe("sessionActivityQuery", () => {
	it("scopes to the org + session and returns a single row", () => {
		const { sql } = compileUnsafe(sessionActivityQuery(), sessionParams)
		expect(sql).toContain("OrgId = 'org_1'")
		expect(sql).toContain("SessionId = 'sess_1'")
		expect(sql).toContain("LIMIT 1")
	})
})

describe("sessionTranscriptQuery order", () => {
	it("reads from the session's start by default and from its end when asked", () => {
		expect(compileUnsafe(sessionTranscriptQuery(), sessionParams).sql).toMatch(
			/ORDER BY timestamp ASC, seq ASC/i,
		)
		expect(compileUnsafe(sessionTranscriptQuery({ newestFirst: true }), sessionParams).sql).toMatch(
			/ORDER BY timestamp DESC, seq DESC/i,
		)
	})
})

describe("sessionEventMatchQuery", () => {
	const params = {
		orgId: OrgId.make("org_1"),
		startTime: "2026-01-01 00:00:00",
		endTime: "2026-01-01 01:00:00",
	}

	it("asks for the session's error apart from the matching event", () => {
		const { sql } = compileUnsafe(
			sessionEventMatchQuery({ minStatus: 500, sessionHasError: true }),
			params,
		)
		expect(sql).toMatch(/countIf\([^)]*NetStatus >= 500\) AS matchCount/)
		expect(sql).toMatch(/countIf\([^)]*Type = 'error'\) AS errorEventCount/)
		expect(sql).toMatch(/NetStatus >= 500 OR [^)]*Type = 'error'/)
		expect(sql).toMatch(
			/HAVING countIf\([^)]*NetStatus >= 500\) > 0\s+AND countIf\([^)]*Type = 'error'\) > 0/,
		)
	})

	it("matches a URL against the page and the request", () => {
		const { sql } = compileUnsafe(sessionEventMatchQuery({ urlSearch: "/api/orders" }), params)
		expect(sql).toMatch(/\bUrl ILIKE '%\/api\/orders%' OR .*NetUrl ILIKE '%\/api\/orders%'/)
	})
})
