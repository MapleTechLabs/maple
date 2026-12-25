import { expect, it } from "vitest"
import { renderMigrationEmail } from "./migration"
import { migrationCheckProps, migrationHistoryProps, migrationProblemProps } from "./samples"

it("migration emails", () => {
	for (const props of [migrationHistoryProps, migrationCheckProps, migrationProblemProps]) {
		const html = renderMigrationEmail({ ...props, orgName: "Acme <Labs>", title: "<b>api</b>" })
		// Every token is filled, and names from the code are escaped.
		expect.soft(html).not.toMatch(/\[\[#?[A-Za-z0-9_]+\]\]/)
		expect.soft(html).toContain("Migration of Acme &lt;Labs&gt;")
		expect.soft(html).toContain("&lt;b&gt;api&lt;/b&gt;")
		expect.soft(html).toContain(`href="${props.link.url}"`)
	}
})
