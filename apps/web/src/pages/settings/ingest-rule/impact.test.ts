import { expect, it } from "vitest"
import { parseLogsWhereClause } from "@maple/views/logs/explorer/advanced-filter-sync"
import { failedLogsHref } from "./hrefs"
import { detail, headline } from "./impact"

const COUNTS = { matched: 1_200, dropped: 0, dropped_bytes: 0, redacted_values: 0, parse_failed: 0 }

it("a parse rule's row says how many logs had a failed step", () => {
	expect(headline("parse", COUNTS)).toBe("1.2K logs parsed")
	expect(detail("parse", COUNTS)).toBe("No failed steps")
	expect(detail("parse", { ...COUNTS, parse_failed: 1 })).toBe("1 log with a failed step")
	expect(detail("parse", { ...COUNTS, parse_failed: 340 })).toBe("340 logs with a failed step")
})

it("the failed logs open under a filter the logs page can show and edit", () => {
	const search = new URL(failedLogsHref("7d"), "https://app.maple.dev").searchParams
	expect(search.get("timePreset")).toBe("7d")
	expect(search.get("whereClause")).toBe("attr.maple.parse.error exists")
	expect(parseLogsWhereClause("attr.maple.parse.error exists")).toMatchObject({
		filters: { attributeFilters: [{ key: "maple.parse.error", matchMode: "exists" }] },
	})
})
