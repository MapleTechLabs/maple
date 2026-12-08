// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { DashboardVariableSchema } from "@maple/domain/http"
import { componentHtml } from "@maple/views/testing/render"
import { Layer } from "effect"
import { describe, expect, it } from "vitest"
import { seededVariablesManager, VariablesManager } from "./VariablesManager"

type Variable = typeof DashboardVariableSchema.Type

const VARIABLES: ReadonlyArray<Variable> = [
	{ name: "service", type: "query", source: { kind: "facet", facet: "service" } },
	{
		name: "env",
		label: "Environment",
		type: "custom",
		options: [{ value: "production" }, { value: "staging" }],
		defaultValue: "production",
		includeAll: true,
	},
	{ name: "q", label: "Search", type: "textbox" },
]

describe("dashboard variables manager", () => {
	it("renders intro and add button when no variables exist", async () => {
		const html = await componentHtml(
			VariablesManager,
			{ id: "dashboard-variables-dialog", open: true, variables: [] },
			Layer.empty,
		)
		expect(html).toContain("Dashboard variables")
		expect(html).toContain("A variable adds a selector to the toolbar")
		expect(html).toContain("Add variable")
	})

	it("lists saved variables and expands the editing row when seeded", async () => {
		const listHtml = await componentHtml(
			VariablesManager,
			{ id: "dashboard-variables-dialog", open: true, variables: VARIABLES },
			Layer.empty,
		)
		expect(listHtml).toContain("$service")
		expect(listHtml).toContain("$env")
		expect(listHtml).toContain("$q")

		const editHtml = await componentHtml(
			seededVariablesManager(1),
			{ id: "dashboard-variables-dialog", open: true, variables: VARIABLES },
			Layer.empty,
		)
		expect(editHtml).toContain("Environment")
		expect(editHtml).toContain("production")
	})

	it("surfaces duplicate variable names and invalid editing names", async () => {
		const dupHtml = await componentHtml(
			VariablesManager,
			{
				id: "dashboard-variables-dialog",
				open: true,
				variables: [
					{ name: "env", type: "textbox" },
					{ name: "env", type: "custom", options: [] },
				],
			},
			Layer.empty,
		)
		expect(dupHtml).toContain('Another variable is already named "env".')
		expect(dupHtml).toContain('disabled="" type="submit">Save variables</button>')

		const invalidHtml = await componentHtml(
			seededVariablesManager(0),
			{
				id: "dashboard-variables-dialog",
				open: true,
				variables: [{ name: "bad name", type: "textbox" }],
			},
			Layer.empty,
		)
		expect(invalidHtml).toContain("Names start with a letter, then letters, digits, or underscores.")
	})
})
