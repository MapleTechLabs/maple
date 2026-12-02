// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit hosts list drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Layer } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { InstallModal } from "../kit/InstallModal"
import { HOSTS_STATES } from "./fixture-data"
import { fixtureIngestKey, hostsFixtureLayer, hostsFixtureProps, silentRequests } from "./fixtures"
import { HostsListPageNoDeps } from "./HostsListPage"

// Code blocks draw highlighted once the highlighter has loaded; every baseline waits for it.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("hosts list parity", () => {
	it.each(Arr.filter(HOSTS_STATES, ([, answers]) => answers.isInstallOpen !== true))(
		"draws %s as the Foldkit page did",
		async (name, answers) => {
			const html = await componentHtml(
				HostsListPageNoDeps,
				hostsFixtureProps("org_acme", answers.search ?? {}),
				hostsFixtureLayer(answers),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
		},
	)

	it("draws the open install modal as the Foldkit page inserted it", async () => {
		const html = await componentHtml(
			InstallModal,
			{ id: "infra-hosts-install", orgId: "org_acme", defaultTab: "hosts", open: true },
			Layer.mergeAll(fixtureIngestKey, silentRequests),
		)
		await expect(html).toMatchFileSnapshot("__parity__/install-modal.html")
	})
})
