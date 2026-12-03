// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each `/sources/new` state the native page draws, held to the baseline the Foldkit page drew
// (`__parity__/<state>.html`). The drawer's states hold the flow's two parts as the Foldkit embed drew
// them (`headerEmbed` then `bodyEmbed` in one div); the sheet around them is quick start's
// `connect-drawer-open`.
// Intended differences, updated in the baselines: Vercel's card sits in one `display: contents` div
// (an Effect UI child component has one root), and the rules' signal grid is the kit `Grid`, whose
// classes come in another order (same rules), as on the source page.
import { componentHtml } from "@maple/views/parity/render"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { titleId } from "@maple/views/ui/dialog.helpers"
import { Array as Arr, Effect } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import {
	connectFixtureLayer,
	connectFixtureProps,
	seededConnectImpl,
	seededConnectPage,
} from "./connect-fixtures"
import { type ConnectCase, CONNECT_STATES } from "./connect-states"
import { ConnectDef } from "./def"
import { hasOwnFlow } from "./generic-flow"
import { StepBody, TitleContent } from "./view"

beforeAll(() => Effect.runPromise(awaitHighlighter))

/** The states whose step the native page draws as the Foldkit page did. */
const PORTED = Arr.filter(
	CONNECT_STATES,
	([, c]) =>
		c.host !== "drawer" &&
		(c.integration === undefined || c.integration === "vercel" || hasOwnFlow(c.integration)),
)

const DRAWER = Arr.filter(CONNECT_STATES, ([, c]) => c.host === "drawer")

/**
 * The drawer's flow without the sheet: its header content, then its step, as the baseline holds them
 * (drawn with the title id `connect-drawer-title`; in quick start's sheet it is the sheet's own).
 */
const drawerParts = (c: ConnectCase) =>
	ConnectDef.make({
		...seededConnectImpl(c),
		view: (h, model) =>
			h.div.children(
				TitleContent(h, h.props, model, h.queries, titleId("connect-drawer")),
				StepBody(h, h.props, model, h.queries),
			),
	})

describe("/sources/new parity", () => {
	it.each(PORTED)("draws %s", async (name, c) => {
		const html = await componentHtml(
			seededConnectPage(c),
			connectFixtureProps("org_parity", c),
			connectFixtureLayer(c),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})

	it.each(DRAWER)("draws %s in the drawer", async (name, c) => {
		const html = await componentHtml(
			drawerParts(c),
			connectFixtureProps("org_parity", c),
			connectFixtureLayer(c),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
