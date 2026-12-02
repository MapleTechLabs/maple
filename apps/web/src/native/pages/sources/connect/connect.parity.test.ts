// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each `/sources/new` state the native page draws, held to the baseline the Foldkit page drew
// (`__parity__/<state>.html`). The drawer's states stay with the Foldkit flow until quick start ports.
// Intended differences, updated in the baselines: Vercel's card sits in one `display: contents` div
// (an Effect UI child component has one root), and the rules' signal grid is the kit `Grid`, whose
// classes come in another order (same rules), as on the source page.
import { componentHtml } from "@maple/views/parity/render"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { Array as Arr, Effect } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { connectFixtureLayer, connectFixtureProps, seededConnectPage } from "./connect-fixtures"
import { CONNECT_STATES } from "./connect-states"
import { hasOwnFlow } from "./generic-flow"

beforeAll(() => Effect.runPromise(awaitHighlighter))

/** The states whose step the native page draws as the Foldkit page did. */
const PORTED = Arr.filter(
	CONNECT_STATES,
	([, c]) =>
		c.host !== "drawer" &&
		(c.integration === undefined || c.integration === "vercel" || hasOwnFlow(c.integration)),
)

describe("/sources/new parity", () => {
	it.each(PORTED)("draws %s", async (name, c) => {
		const html = await componentHtml(
			seededConnectPage(c),
			connectFixtureProps("org_parity", c),
			connectFixtureLayer(c),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
