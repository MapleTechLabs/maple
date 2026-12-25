import { READY_MIGRATION_TOOLS } from "@maple/domain/migration/model"
import { MIGRATION_RECORDS, migrationSpecDocument } from "@maple/domain/migration/spec"
import { Array as Arr, Record as Rec, Schema } from "effect"
import { expect, it } from "vitest"
import { MIGRATION_EXAMPLES } from "../../lib/migration-spec"
import { GET as guide } from "../../pages/migrate.md"
import { GET as specJson } from "../../pages/migrate/spec.json"
import { GET as specPage } from "../../pages/migrate/spec.md"
import { GET as script, getStaticPaths } from "../../pages/migrate/scripts/[...script].mjs"

// These routes read nothing of the context but `props`.
const context = {} as Parameters<typeof guide>[0]

it.each(Rec.keys(MIGRATION_EXAMPLES))("shows a %s record the import accepts", async (signal) => {
	const example = MIGRATION_EXAMPLES[signal]
	const decode = Schema.decodeUnknownSync(MIGRATION_RECORDS[signal], { onExcessProperty: "error" })
	expect(decode(example)).toEqual(example)
	expect(await (await specPage(context)).text()).toContain(JSON.stringify(example, null, 2))
})

it("fills in the page and publishes the schema of every signal", async () => {
	const page = await (await specPage(context)).text()
	expect(page).not.toMatch(/\{\{\w+\}\}/)
	const most = migrationSpecDocument().migration.max_issues
	expect(page).toContain(`at most ${most} issues`)
	expect(page).toMatch(/`comments`.*list of up to 200: /)
	expect(page).toMatch(/`comments`.*`body` \(string, up to 10000 characters\)/)
	expect(page).toMatch(/`exception`.*`stack` \(optional, string, up to \d+ characters\)/)
	// The runner has no dependencies, so it repeats the number.
	const runner = getStaticPaths().find(({ params }) => params.script === "run")?.props.source
	expect(runner?.replaceAll("_", "")).toContain(`ISSUESMAX = ${most}`)
	expect(Rec.keys((await (await specJson(context)).json()).records)).toEqual(Rec.keys(MIGRATION_RECORDS))
})

it("links only to scripts that are served", async () => {
	const served = Arr.map(getStaticPaths(), ({ params }) => params.script)
	const pages = `${await (await guide(context)).text()}${await (await specPage(context)).text()}`
	const linked = [...pages.matchAll(/maple\.dev\/migrate\/scripts\/([\w/-]+)\.mjs/g)].map(
		([, name]) => name,
	)
	// The guide links the adapters as `<tool>.mjs`.
	const adapters = Arr.map(READY_MIGRATION_TOOLS, (tool) => `adapters/${tool}`)
	expect(new Set(linked)).toEqual(new Set(Arr.difference(served, adapters)))
	for (const { props } of getStaticPaths()) {
		// SAFETY: the route reads nothing but `props`.
		const response = await script({ props } as Parameters<typeof script>[0])
		expect(await response.text()).toBe(props.source)
	}
})
