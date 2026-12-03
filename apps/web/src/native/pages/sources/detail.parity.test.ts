// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit source page drew before it was removed
// (`__parity__/detail-<state>.html`, written while both pages rendered the same markup).
// Intended differences, updated in the baselines: a resource attribute row is an `HStack`, which
// writes `items-stretch` (flex's default, so the row looks the same); and the Prometheus and AWS
// cards hold their siblings in one `display: contents` div (an Effect UI view has one root); the
// rules' signal grid is the kit `Grid`, whose classes come in another order (same rules).
import { componentHtml } from "@maple/views/parity/render"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { Effect } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { detailFixtureLayer, detailFixtureProps, seededDetailPage } from "./detail-fixtures"
import { DETAIL_STATES } from "./detail-states"

beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("source detail parity", () => {
	it.each(DETAIL_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			seededDetailPage(answers),
			detailFixtureProps("org_parity", answers),
			detailFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/detail-${name}.html`)
	})
})
