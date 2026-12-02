// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit containers list drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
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
})
