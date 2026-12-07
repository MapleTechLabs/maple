import { describe, expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/primitives"
import { likeContains, likeLiteral } from "./like"
import { logsListQuery } from "./queries/logs"
import { listMetricsQuery } from "./queries/metrics"
import { sessionEventMatchQuery } from "./queries/session-events"
import { sessionReplaysListQuery } from "./queries/session-replays"

describe("likeLiteral and likeContains", () => {
	it("escapes %, _, and \\ in LIKE patterns", () => {
		expect(likeLiteral("50%_off")).toBe("50\\%\\_off")
		expect(likeLiteral("a\\b%c_d")).toBe("a\\\\b\\%c\\_d")
		expect(likeContains("50%_off")).toBe("%50\\%\\_off%")
	})

	it("escapes LIKE wildcards in logs, metrics, session-events, and session-replays ILIKE queries", () => {
		const params = {
			orgId: OrgId.make("org_1"),
			startTime: "2026-01-01 00:00:00",
			endTime: "2026-01-01 01:00:00",
		}
		const logsSql = compileUnsafe(logsListQuery({ search: "50%_off" }), params).sql
		expect(logsSql).toContain("50\\\\%\\\\_off")

		const metricsSql = compileUnsafe(listMetricsQuery({ search: "50%_off" }), params).sql
		expect(metricsSql).toContain("50\\\\%\\\\_off")

		const eventsSql = compileUnsafe(
			sessionEventMatchQuery({ urlSearch: "50%_off", messageSearch: "50%_off" }),
			params,
		).sql
		expect(eventsSql).toContain("50\\\\%\\\\_off")

		const replaysSql = compileUnsafe(
			sessionReplaysListQuery({ search: "50%_off", userSearch: "50%_off" }),
			params,
		).sql
		expect(replaysSql).toContain("50\\\\%\\\\_off")
	})
})
