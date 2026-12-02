// Baselines: the Foldkit findings and repo scan pages' HTML per lab state, written while the Foldkit pages
// still render. Each native page's parity test holds its states to these files.
import { foldkitHtml } from "@maple/views/parity/render"
import type { Html, HtmlBuilder } from "foldkit/html"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import * as Findings from "../../../lab/security-lab/findings-states"
import * as RepoScan from "../../../lab/security-lab/repo-scan-states"
import { context } from "../../../lab/security-lab/scenarios"
import { view as findingsView } from "../../../page/security/findings/view"
import { view as repoScanView } from "../../../page/security/repo-scan/view"
import { SECURITY_NOW_MS } from "./fixtures"

/** A Foldkit page view drawn to HTML, its message type read off the view. */
const drawView = <Model, Inputs, M>(
	view: (model: Model, inputs: Inputs, h: HtmlBuilder<M>) => Html,
	model: Model,
	inputs: Inputs,
): Promise<string> => foldkitHtml<M>((h) => view(model, inputs, h))

const file = (folder: string, state: string) => `${folder}/__parity__/${state}.html`

describe("security baselines", () => {
	it.each(Findings.STATES)("draws findings %s", async (state) => {
		const { model } = Findings.labInit({ nowMs: SECURITY_NOW_MS, state })
		await expect(await drawView(findingsView, model, { context })).toMatchFileSnapshot(
			file("findings", state),
		)
	})

	const repoStates = Arr.flatMap(["secret", "misconfiguration"] as const, (kind) =>
		Arr.map(RepoScan.STATES, (state) => [kind, state] as const),
	)
	it.each(repoStates)("draws repo scan %s %s", async (kind, state) => {
		const { model } = RepoScan.labInit({ nowMs: SECURITY_NOW_MS, state, kind })
		const pageContext = { ...context, hasSecurityPosture: model.isEnabled }
		await expect(await drawView(repoScanView, model, { context: pageContext })).toMatchFileSnapshot(
			file("repo-scan", `${kind}-${state}`),
		)
	})
})
