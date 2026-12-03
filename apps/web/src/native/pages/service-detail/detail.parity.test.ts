// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit /services/$serviceName page drew
// (`__parity__/detail-<state>.html`, from `detail.baseline.test.ts`).
import { componentHtml, firstDifference } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { DETAIL_STATES } from "./detail-fixture-states"
import { serviceDetailFixtureLayer, serviceDetailFixtureProps } from "./fixtures"
import { ServiceDetailPageNoDeps } from "./ServiceDetailPage"

/** The Foldkit page's HTML per state, as `detail.baseline.test.ts` wrote it. */
const BASELINES: Readonly<Record<string, string>> = import.meta.glob("./__parity__/detail-*.html", {
	query: "?raw",
	import: "default",
	eager: true,
})

const baseline = (state: string) => BASELINES[`./__parity__/detail-${state}.html`] ?? ""

describe("service detail parity", () => {
	it.each(Arr.map(DETAIL_STATES, (state) => [state.name, state] as const))(
		"%s matches the Foldkit page",
		async (name, state) => {
			const got = await componentHtml(
				ServiceDetailPageNoDeps,
				serviceDetailFixtureProps("org_parity", state),
				serviceDetailFixtureLayer(state.answers, state.nowMs),
			)
			expect(firstDifference(baseline(name), got)).toBeNull()
		},
	)
})
