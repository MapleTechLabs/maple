// Baselines: every Security Center page's HTML per lab state, written while the Foldkit pages
// still render. Each native page's parity test holds its states to these files.
import { foldkitHtml } from "@maple/views/parity/render"
import type { Html, HtmlBuilder } from "foldkit/html"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import * as Compliance from "../../../lab/security-lab/compliance-states"
import * as Devices from "../../../lab/security-lab/devices-states"
import * as Findings from "../../../lab/security-lab/findings-states"
import * as RepoScan from "../../../lab/security-lab/repo-scan-states"
import { build, context, SCENARIOS } from "../../../lab/security-lab/scenarios"
import { view as auditLogView } from "../../../page/security/audit-log/view"
import { view as cloudView } from "../../../page/security/cloud/view"
import { view as complianceView } from "../../../page/security/compliance/view"
import { view as dependenciesView } from "../../../page/security/dependencies/view"
import { view as detectionFormView } from "../../../page/security/detection-form/view"
import { view as devicesView } from "../../../page/security/devices/view"
import { view as findingView } from "../../../page/security/finding/view"
import { view as findingsView } from "../../../page/security/findings/view"
import { view as repoScanView } from "../../../page/security/repo-scan/view"
import { view as runView } from "../../../page/security/run/view"
import { view as tabsView } from "../../../page/security/tabs/view"
import { view as telemetryView } from "../../../page/security/telemetry/view"
import { SECURITY_NOW_MS } from "./fixtures"

/** A Foldkit page view drawn to HTML, its message type read off the view. */
const drawView = <Model, Inputs, M>(
	view: (model: Model, inputs: Inputs, h: HtmlBuilder<M>) => Html,
	model: Model,
	inputs: Inputs,
): Promise<string> => foldkitHtml<M>((h) => view(model, inputs, h))

/** The scenario's page folder and how to draw it. */
const scenarioDraw = (scenario: (typeof SCENARIOS)[number]): readonly [string, Promise<string>] => {
	const built = build(scenario, SECURITY_NOW_MS)
	const inputs = { context }
	switch (built._tag) {
		case "Tabs":
			return ["tabs", drawView(tabsView, built.step.model, inputs)]
		case "Run":
			return ["run", drawView(runView, built.step.model, inputs)]
		case "Finding":
			return ["finding", drawView(findingView, built.step.model, inputs)]
		case "Telemetry":
			return ["telemetry", drawView(telemetryView, built.step.model, inputs)]
		case "AuditLog":
			return ["audit-log", drawView(auditLogView, built.step.model, inputs)]
		case "DetectionForm":
			return ["detection-form", drawView(detectionFormView, built.step.model, inputs)]
		case "Dependencies":
			return ["dependencies", drawView(dependenciesView, built.step.model, inputs)]
		case "Cloud":
			return ["cloud", drawView(cloudView, built.step.model, inputs)]
	}
}

const file = (folder: string, state: string) => `${folder}/__parity__/${state}.html`

describe("security baselines", () => {
	it.each(SCENARIOS)("draws %s", async (scenario) => {
		const [folder, html] = scenarioDraw(scenario)
		await expect(await html).toMatchFileSnapshot(file(folder, scenario))
	})

	it.each(Devices.STATES)("draws devices %s", async (state) => {
		const { model } = Devices.labInit({ nowMs: SECURITY_NOW_MS, state })
		await expect(await drawView(devicesView, model, { context })).toMatchFileSnapshot(
			file("devices", state),
		)
	})

	it.each(Findings.STATES)("draws findings %s", async (state) => {
		const { model } = Findings.labInit({ nowMs: SECURITY_NOW_MS, state })
		await expect(await drawView(findingsView, model, { context })).toMatchFileSnapshot(
			file("findings", state),
		)
	})

	it.each(Compliance.STATES)("draws compliance %s", async (state) => {
		const { model } = Compliance.labInit({ nowMs: SECURITY_NOW_MS, state })
		await expect(await drawView(complianceView, model, { context })).toMatchFileSnapshot(
			file("compliance", state),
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
