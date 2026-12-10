// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The services list's never-sent state as rendered HTML: which of its two lists carries the setup prompt.
import { componentHtml } from "@maple/views/testing/render"
import { Effect } from "effect"
import { assert, describe, it } from "vitest"
import { DESKTOP_MEDIA } from "../../context"
import { type ServicesListAnswers, servicesListFixtureLayer, servicesListFixtureProps } from "./list-fixtures"
import { ServicesListPageNoDeps } from "./ServicesListPage"

const NEVER_SENT: ServicesListAnswers = {
	overview: () => Effect.succeed([]),
	sparklines: () => Effect.succeed({}),
	facets: () => Effect.succeed({ environments: [], namespaces: [], commitShas: [] }),
	baseline: () => Effect.succeed([]),
	anomalies: () => Effect.succeed([]),
	incidents: [],
	commits: () => Effect.succeed({}),
	presence: () => Effect.succeed({ traces: { status: "absent", lastSeenMs: null } }),
}

const PROMPT = 'data-slot="setup-prompt"'
const neverSent = (media: typeof DESKTOP_MEDIA) =>
	componentHtml(
		ServicesListPageNoDeps,
		{ ...servicesListFixtureProps("org_acme", {}), media },
		servicesListFixtureLayer(NEVER_SENT),
	)

describe("services list: never sent", () => {
	it("on a desktop the table carries the setup prompt, and the hidden phone list has none", async () => {
		const html = await neverSent(DESKTOP_MEDIA)
		assert.include(html, "No services yet")
		assert.match(html, new RegExp(`<table[\\s\\S]*${PROMPT}[\\s\\S]*</table>`))
		assert.notMatch(html, new RegExp(`${PROMPT}[\\s\\S]*${PROMPT}`))
	})

	it("on a phone the list carries it, and the hidden table has none", async () => {
		const html = await neverSent({ ...DESKTOP_MEDIA, isMobile: true, isBelowSm: true })
		assert.include(html, "No services yet")
		assert.match(html, new RegExp(`</table>[\\s\\S]*${PROMPT}`))
		assert.notMatch(html, new RegExp(`${PROMPT}[\\s\\S]*${PROMPT}`))
	})
})
