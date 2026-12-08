import { Array as Arr } from "effect"
import { describe, expect, test } from "vitest"
import { advisorFindings, projectViews } from "./derive"
import { insights, row, status } from "./fixture-data"

describe("projectViews", () => {
	test("keeps a project that still has metrics after discovery dropped it", () => {
		const views = projectViews(status(), [row("goneprojectaaaaaaaaa")])
		expect(Arr.map(views, (view) => [view.ref, view.collection])).toEqual([
			["storefrontaaaaaaaaaa", "waiting"],
			["newprojectaaaaaaaaaa", "waiting"],
			["sandboxaaaaaaaaaaaaa", "off"],
			["goneprojectaaaaaaaaa", "collecting"],
		])
	})
})

describe("advisorFindings", () => {
	test("puts every project's errors before warnings and names each finding's project", () => {
		const findings = advisorFindings(
			{
				insights: [insights("newprojectaaaaaaaaaa"), insights("storefrontaaaaaaaaaa")],
				failedRefs: [],
			},
			new Map([["storefrontaaaaaaaaaa", "storefront"]]),
		)
		expect(Arr.map(findings, (finding) => [finding.lint.title, finding.projectName])).toEqual([
			["RLS disabled in public", "newprojectaaaaaaaaaa"],
			["RLS disabled in public", "storefront"],
			["Unindexed foreign keys", "newprojectaaaaaaaaaa"],
			["Unindexed foreign keys", "storefront"],
		])
	})
})
