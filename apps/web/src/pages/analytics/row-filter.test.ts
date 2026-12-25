import { expect, it } from "vitest"
import { withRowFilter } from "./AnalyticsPage"

it("a site's page row sets its site too, and the same row again clears both", () => {
	const picked = withRowFilter({ country: "DE" }, "pagePath", "/pricing", "docs.example.com")
	expect(picked).toMatchObject({ country: "DE", pagePath: "/pricing", host: "docs.example.com" })

	const other = withRowFilter(picked, "pagePath", "/pricing", "example.com")
	expect(other).toMatchObject({ pagePath: "/pricing", host: "example.com" })

	const cleared = withRowFilter(picked, "pagePath", "/pricing", "docs.example.com")
	expect([cleared.pagePath, cleared.host, cleared.country]).toEqual([undefined, undefined, "DE"])
})
