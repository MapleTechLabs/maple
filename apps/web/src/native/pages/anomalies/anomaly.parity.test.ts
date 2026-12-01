// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit anomaly page drew before it was removed
// (`__parity__/<state>.html`, written while both pages rendered the same markup).
import { AnomalyIncidentNotFoundError } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import type { ENTRY_MODEL } from "./AnomalyPage"
import {
	ANOMALY_ID,
	ANOMALY_NOW,
	anomalyIncident,
	anomalyTimeseries,
	ERROR_SPIKE,
	errorIssue,
	LINK_ISSUES,
	LINKED_ISSUE,
	RESOLVED,
} from "./fixture-wire"
import { type AnomalyAnswers, anomalyFixtureLayer, anomalyFixtureProps, seededAnomalyPage } from "./fixtures"

const COLORS = {
	"--destructive": "#e5484d",
	"--severity-error": "#e5484d",
	"--severity-warn": "#f5a524",
	"--muted-foreground": "#8b8d98",
	"--border": "#2e3035",
	"--background": "#111113",
}

const failure = toLoadFailure(new Error("The API is down"))
const notFound = toLoadFailure(
	new AnomalyIncidentNotFoundError({ message: "Anomaly incident not found", incidentId: ANOMALY_ID }),
)

type Seed = Partial<typeof ENTRY_MODEL>

/** The clock read, and the chart library and theme colours in, as they are once the page has mounted. */
const MOUNTED: Seed = {
	nowMs: ANOMALY_NOW,
	chartRuntime: { _tag: "Ready" },
	themeColors: COLORS,
}

type State = Readonly<{
	answers: AnomalyAnswers
	seed?: Seed
	analyst?: boolean
	aiCardGate?: "trial"
}>

const loaded = (overrides: Readonly<Record<string, unknown>> = {}): AnomalyAnswers => ({
	incident: Effect.succeed(anomalyIncident(overrides)),
	timeseries: Effect.succeed(anomalyTimeseries()),
})

const LINKED = { error_issue_id: LINKED_ISSUE }
const ANALYST = Policy.grantsOf(["org:analyst"])
const linkDialog = (issues: AnomalyAnswers["linkIssues"], allServices = false): State => ({
	answers: { ...loaded(), linkIssues: issues },
	seed: { ...MOUNTED, linkOpen: true, linkOpening: 1, linkAllServices: allServices },
})

const STATES: ReadonlyArray<readonly [string, State]> = [
	["loading", { answers: { incident: null }, seed: { nowMs: ANOMALY_NOW } }],
	["failed", { answers: { incident: Effect.fail(failure) }, seed: MOUNTED }],
	["not-found", { answers: { incident: Effect.fail(notFound) }, seed: MOUNTED }],
	["open", { answers: loaded(), seed: MOUNTED }],
	// Before the series answers, the chart's theme and runtime are not in yet either.
	[
		"series-loading",
		{ answers: { incident: Effect.succeed(anomalyIncident()) }, seed: { nowMs: ANOMALY_NOW } },
	],
	[
		"series-failed",
		{
			answers: { incident: Effect.succeed(anomalyIncident()), timeseries: Effect.fail(failure) },
			seed: MOUNTED,
		},
	],
	[
		"series-empty",
		{
			answers: {
				incident: Effect.succeed(anomalyIncident()),
				timeseries: Effect.succeed(anomalyTimeseries(true)),
			},
			seed: MOUNTED,
		},
	],
	["stale", { answers: loaded(), seed: { ...MOUNTED, nowMs: ANOMALY_NOW + 30 * 86_400_000 } }],
	["resolved", { answers: loaded(RESOLVED), seed: MOUNTED }],
	["analyst", { answers: { ...loaded(), grants: ANALYST }, seed: MOUNTED, analyst: true }],
	["analyst-linked", { answers: { ...loaded(LINKED), grants: ANALYST }, seed: MOUNTED, analyst: true }],
	["ai-card-trial", { answers: loaded(), seed: MOUNTED, aiCardGate: "trial" }],
	["linked-loading", { answers: loaded(LINKED), seed: MOUNTED }],
	["linked-failed", { answers: { ...loaded(LINKED), linkedIssue: Effect.fail(failure) }, seed: MOUNTED }],
	[
		"linked-loaded",
		{
			answers: {
				...loaded(LINKED),
				linkedIssue: Effect.succeed(
					errorIssue(LINKED_ISSUE, "CheckoutError", { message: "card declined", claimed: true }),
				),
			},
			seed: MOUNTED,
		},
	],
	["error-spike", { answers: loaded(ERROR_SPIKE), seed: MOUNTED }],
	// The dialog baselines dropped `data-starting-style`: the Foldkit page drew its dialog mid-entry,
	// while a seeded Model mounts it open (`defaultOpen`, no entry transition). Same open dialog.
	["resolve-dialog", { answers: loaded(), seed: { ...MOUNTED, resolveOpen: true } }],
	["link-dialog-loading", linkDialog(null)],
	["link-dialog", linkDialog(Effect.succeed(LINK_ISSUES))],
	["link-dialog-empty", linkDialog(Effect.succeed([]))],
	["link-dialog-all", linkDialog(Effect.succeed(LINK_ISSUES), true)],
]

describe("anomaly page parity", () => {
	it.each(STATES)("draws %s", async (name, state) => {
		const html = await componentHtml(
			seededAnomalyPage(state.seed ?? {}),
			anomalyFixtureProps("org_parity", {
				requiresSession: state.analyst ?? false,
				aiCardGate: state.aiCardGate,
			}),
			anomalyFixtureLayer(state.answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
