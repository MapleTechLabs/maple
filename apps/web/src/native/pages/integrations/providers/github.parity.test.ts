// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state of GitHub's card held to the baseline the Foldkit card drew (`__parity__/github-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { githubLayer, githubProps, seededGithubCard } from "./github-fixtures"
import { GITHUB_STATES } from "./github-states"

describe("GitHub card parity", () => {
	it.each(GITHUB_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(seededGithubCard(c), githubProps(c), githubLayer(c))
		await expect(html).toMatchFileSnapshot(`__parity__/github-${name}.html`)
	})
})
