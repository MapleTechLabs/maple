import { createQueryDraft } from "@maple/query-client/query-builder"
import { describe, expect, test } from "vitest"
import { switchDataSource } from "./change"

describe("switchDataSource", () => {
	const traces = { ...createQueryDraft(1), whereClause: "service.name = checkout AND root_only = true" }

	test("leaving traces drops root spans only and keeps the rest of the filter", () => {
		expect.soft(switchDataSource(traces, "metrics").whereClause).toBe("service.name = checkout")
		expect.soft(switchDataSource(traces, "logs").whereClause).toBe("service.name = checkout")

		// staying on traces keeps root spans only
		expect
			.soft(switchDataSource(traces, "traces").whereClause)
			.toBe("service.name = checkout AND root_only = true")
	})
})
