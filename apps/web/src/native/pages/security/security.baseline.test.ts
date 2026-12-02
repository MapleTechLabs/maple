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
import { view as detectionsView } from "../../../page/security/detections/view"
import { view as devicesView } from "../../../page/security/devices/view"
import { view as findingView } from "../../../page/security/finding/view"
import { view as findingsView } from "../../../page/security/findings/view"
import { view as repoScanView } from "../../../page/security/repo-scan/view"
import { view as runView } from "../../../page/security/run/view"
import { view as tabsView } from "../../../page/security/tabs/view"
import { view as telemetryView } from "../../../page/security/telemetry/view"
import { SECURITY_NOW_MS } from "./fixtures"

type Draw = (h: HtmlBuilder<unknown>) => Html

/** The scenario's page folder and how to draw it. */
const scenarioDraw = (scenario: (typeof SCENARIOS)[number]): readonly [string, Draw] => {
	const built = build(scenario, SECURITY_NOW_MS)
	const inputs = { context }
	switch (built._tag) {
		case "Tabs":
			return ["tabs", (h) => tabsView(built.step.model, inputs, h)]
		case "Run":
			return ["run", (h) => runView(built.step.model, inputs, h)]
		case "Finding":
			return ["finding", (h) => findingView(built.step.model, inputs, h)]
		case "Telemetry":
			return ["telemetry", (h) => telemetryView(built.step.model, inputs, h)]
		case "AuditLog":
			return ["audit-log", (h) => auditLogView(built.step.model, inputs, h)]
		case "Detections":
			return ["detections", (h) => detectionsView(built.step.model, inputs, h)]
		case "DetectionForm":
			return ["detection-form", (h) => detectionFormView(built.step.model, inputs, h)]
		case "Dependencies":
			return ["dependencies", (h) => dependenciesView(built.step.model, inputs, h)]
		case "Cloud":
			return ["cloud", (h) => cloudView(built.step.model, inputs, h)]
	}
}

const html = (render: Draw) => foldkitHtml(render)
const file = (folder: string, state: string) => `${folder}/__parity__/${state}.html`

describe("security baselines", () => {
	it.each(SCENARIOS)("draws %s", async (scenario) => {
		const [folder, render] = scenarioDraw(scenario)
		await expect(await html(render)).toMatchFileSnapshot(file(folder, scenario))
	})

	it.each(Devices.STATES)("draws devices %s", async (state) => {
		const { model } = Devices.labInit({ nowMs: SECURITY_NOW_MS, state })
		await expect(await html((h) => devicesView(model, { context }, h))).toMatchFileSnapshot(
			file("devices", state),
		)
	})

	it.each(Findings.STATES)("draws findings %s", async (state) => {
		const { model } = Findings.labInit({ nowMs: SECURITY_NOW_MS, state })
		await expect(await html((h) => findingsView(model, { context }, h))).toMatchFileSnapshot(
			file("findings", state),
		)
	})

	it.each(Compliance.STATES)("draws compliance %s", async (state) => {
		const { model } = Compliance.labInit({ nowMs: SECURITY_NOW_MS, state })
		await expect(await html((h) => complianceView(model, { context }, h))).toMatchFileSnapshot(
			file("compliance", state),
		)
	})

	const repoStates = Arr.flatMap(["secret", "misconfiguration"] as const, (kind) =>
		Arr.map(RepoScan.STATES, (state) => [kind, state] as const),
	)
	it.each(repoStates)("draws repo scan %s %s", async (kind, state) => {
		const { model } = RepoScan.labInit({ nowMs: SECURITY_NOW_MS, state, kind })
		const pageContext = { ...context, hasSecurityPosture: model.isEnabled }
		await expect(await html((h) => repoScanView(model, { context: pageContext }, h))).toMatchFileSnapshot(
			file("repo-scan", `${kind}-${state}`),
		)
	})
})
