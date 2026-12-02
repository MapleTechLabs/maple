// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit workloads list drew (`__parity__/<state>.html`).
// Intended: the Foldkit setup state kept its install modal in a hidden span, which its dialog portaled
// out of; the Effect UI dialog opens in place, so the baselines were written without that span.
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Layer } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { InstallModal } from "../kit/InstallModal"
import { fixtureIngestKey, silentRequests } from "../hosts-list/fixtures"
import { WORKLOADS_STATES } from "./fixture-data"
import { workloadsFixtureLayer, workloadsFixtureProps } from "./fixtures"
import { WorkloadsListPageNoDeps } from "./WorkloadsListPage"

// Code blocks draw highlighted once the highlighter has loaded; every baseline waits for it.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("workloads list parity", () => {
	it.each(Arr.filter(WORKLOADS_STATES, ([, answers]) => answers.isInstallOpen !== true))(
		"draws %s as the Foldkit page did",
		async (name, answers) => {
			const html = await componentHtml(
				WorkloadsListPageNoDeps,
				workloadsFixtureProps("org_acme", answers),
				workloadsFixtureLayer(answers),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
		},
	)

	it("draws the open install modal as the Foldkit page inserted it", async () => {
		const html = await componentHtml(
			InstallModal,
			{ id: "infra-workloads-install", orgId: "org_acme", defaultTab: "kubernetes", open: true },
			Layer.mergeAll(fixtureIngestKey, silentRequests),
		)
		await expect(html).toMatchFileSnapshot("__parity__/install-modal.html")
	})
})
