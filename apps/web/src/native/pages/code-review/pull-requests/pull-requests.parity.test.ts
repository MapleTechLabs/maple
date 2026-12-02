// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit Pull requests tab drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { ORG } from "../fixture-data"
import {
	pullRequestsFixtureLayer,
	pullRequestsFixtureProps,
	pullRequestsSeed,
	seededPullRequestsPage,
} from "./fixtures"
import { PULL_REQUESTS_STATES } from "./states"

// `loading-more` keeps the shown rows while the next page reads: a server render mounts fresh, with no
// rows to keep, so the scene test holds its footer (`Load more` busy) instead.
const SERVER_STATES = Arr.filter(PULL_REQUESTS_STATES, ([name]) => name !== "loading-more")

describe("code review pull requests parity", () => {
	it.each(SERVER_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			seededPullRequestsPage(pullRequestsSeed(answers)),
			pullRequestsFixtureProps(ORG, answers),
			pullRequestsFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
