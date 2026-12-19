import { describe, expect, it } from "@effect/vitest"

import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { sessionActivityQuery, sessionTranscriptQuery } from "./session-events"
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
