import { expect, it } from "vitest"
import { dashboardPage } from "./dashboard-page"

it("names a page by path, escaping what a service or session id can hold", () => {
	expect(dashboardPage(["traces", "abc"], { t: undefined })).toBe("/traces/abc")
	expect(dashboardPage(["services", "a/b?c"], { startTime: "2026-12-01 10:00:00" })).toBe(
		"/services/a%2Fb%3Fc?startTime=2026-12-01+10%3A00%3A00",
	)
})
