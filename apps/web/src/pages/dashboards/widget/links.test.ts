import { expect, it } from "vitest"
import { backHref, boardHref } from "./data"
import { widgetFixtureProps } from "./fixtures"

it("the way back to the board keeps the range and variables the editor was opened with", () => {
	const props = {
		...widgetFixtureProps("org_test", { widgetId: "w" }),
		search: { range: "1h", "var-env": "production" },
	}
	expect(boardHref(props)).toContain("range=1h")
	expect(boardHref(props)).toContain("var-env=production")
	expect(boardHref(props)).not.toContain("mode=")
	expect(backHref(props)).toContain("mode=edit")
})
