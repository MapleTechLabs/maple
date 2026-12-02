// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit containers list drew (`__parity__/<state>.html`).
// Intended: the Foldkit setup state kept its install modal in a hidden span, which its dialog portaled
// out of; the Effect UI dialog opens in place, so the baselines were written without that span.
import { componentHtml, parityDifference } from "@maple/views/parity/render"
import { offsetPager } from "../../../../page/infra/kit/offset-pager"
import { avgPeak } from "../../../../page/infra/kit/avg-peak"
import { AvgPeak, AvgPeakContent, OffsetPager } from "../../../kit/InfraCells"
import { avgPeakContent } from "../../../../page/infra/kit/avg-peak"
import { Array as Arr, Effect, Layer } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { InstallModal } from "../kit/InstallModal"
import { CONTAINERS_STATES } from "./fixture-data"
import { containersFixtureLayer, containersFixtureProps } from "./fixtures"
import { fixtureIngestKey, silentRequests } from "../hosts-list/fixtures"
import { ContainersListPageNoDeps } from "./ContainersListPage"

// Code blocks draw highlighted once the highlighter has loaded; every baseline waits for it.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("containers list parity", () => {
	it.each(
		Arr.filter(
			CONTAINERS_STATES,
			([, answers]) => answers.isInstallOpen !== true && answers.pageIndex === undefined,
		),
	)("draws %s as the Foldkit page did", async (name, answers) => {
		const html = await componentHtml(
			ContainersListPageNoDeps,
			containersFixtureProps("org_acme", answers.search ?? {}),
			containersFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})

	it("draws the open install modal as the Foldkit page inserted it", async () => {
		const html = await componentHtml(
			InstallModal,
			{ id: "infra-containers-install", orgId: "org_acme", defaultTab: "docker", open: true },
			Layer.mergeAll(fixtureIngestKey, silentRequests),
		)
		await expect(html).toMatchFileSnapshot("__parity__/install-modal.html")
	})

	// The page-two pager is held here: a server render cannot click Next.
	it.each([0, 50, 100])("draws the pager at offset %i as the Foldkit kit did", async (offset) => {
		const options = {
			offset,
			shown: offset === 100 ? 20 : 50,
			total: 120,
			pageSize: 50,
			noun: "containers",
		}
		const difference = await parityDifference(
			(h) => h.div([], [offsetPager(h, { ...options, onPage: () => null })]),
			(h) => h.div.children(OffsetPager(h, { ...options, onPage: () => null })),
		)
		expect(difference).toBeNull()
	})

	it("draws avg and peak, and their breakdown, as the Foldkit kit did", async () => {
		const options = {
			avg: 0.2,
			peak: 0.9,
			format: (n: number) => `${Math.round(n * 100)}%`,
			note: "Max of replicas",
		}
		expect(
			await parityDifference(
				(h) => avgPeak(h, options),
				(h) => AvgPeak(h, options),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => avgPeakContent(h, options),
				(h) => AvgPeakContent(h, options),
			),
		).toBeNull()
	})
})
