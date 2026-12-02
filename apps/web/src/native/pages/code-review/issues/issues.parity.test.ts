// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit Issues tab drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { ORG } from "../fixture-data"
import { issuesFixtureLayer, issuesFixtureProps, issuesSeed, seededIssuesPage } from "./fixtures"
import { ISSUES_STATES } from "./states"

// `loading-more` keeps the shown rows while the next page reads: a server render mounts fresh, with no
// rows to keep, so the scene test holds its footer (`Load more` busy) instead.
const SERVER_STATES = Arr.filter(ISSUES_STATES, ([name]) => name !== "loading-more")

describe("code review issues parity", () => {
	it.each(SERVER_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			seededIssuesPage(issuesSeed(answers)),
			issuesFixtureProps(ORG, answers),
			issuesFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
