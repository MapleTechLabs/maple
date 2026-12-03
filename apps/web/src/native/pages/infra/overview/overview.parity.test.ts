// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit infra overview drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { Array as Arr, Effect, Layer } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { fixtureIngestKey, silentRequests } from "../hosts-list/fixtures"
import { InstallModal } from "../kit/InstallModal"
import { OVERVIEW_STATES } from "./fixture-data"
import { overviewFixtureLayer, overviewFixtureProps } from "./fixtures"
import { OverviewPageNoDeps } from "./OverviewPage"

// Code blocks draw highlighted once the highlighter has loaded; every baseline waits for it.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("infra overview parity", () => {
	it.each(Arr.filter(OVERVIEW_STATES, ([, answers]) => answers.isInstallOpen !== true))(
		"draws %s as the Foldkit page did",
		async (name, answers) => {
			const html = await componentHtml(
				OverviewPageNoDeps,
				overviewFixtureProps("org_acme", answers),
				overviewFixtureLayer(answers),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
		},
	)

	it("draws the open install modal as the Foldkit page inserted it", async () => {
		const html = await componentHtml(
			InstallModal,
			{ id: "infra-overview-install", orgId: "org_acme", defaultTab: "hosts", open: true },
			Layer.mergeAll(fixtureIngestKey, silentRequests),
		)
		await expect(html).toMatchFileSnapshot("__parity__/install-modal.html")
	})
})
