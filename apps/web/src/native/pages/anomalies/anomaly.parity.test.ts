// Baselines: the Foldkit anomaly page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { AnomalyIncidentNotFoundError } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { Message } from "../../../page/anomalies/detail/message"
import type { Model } from "../../../page/anomalies/detail/model"
import { init, update } from "../../../page/anomalies/detail/update"
import { view } from "../../../page/anomalies/detail/view"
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

const ORG = "org_parity"
const contextOf = (aiCardGate?: "trial"): PageContext => ({
	orgId: Schema.decodeSync(OrgId)(ORG),
	pinnedNamespace: null,
	timeZone: "UTC",
	...(aiCardGate === undefined ? {} : { aiCardGate }),
})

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

type Step = (model: Model) => Message | null

const steps = {
	clock:
		(nowMs = ANOMALY_NOW): Step =>
		() =>
			Message.ReadClock({ nowMs }),
	grants:
		(grants: ReadonlyArray<Policy.Permission>): Step =>
		() =>
			Message.CompletedFetchSession({ orgId: ORG, grants }),
	incident:
		(result: Result.Result<ReturnType<typeof anomalyIncident>, typeof failure>): Step =>
		(model) =>
			Message.CompletedFetchIncident({ key: model.incident.key ?? "", result }),
	series:
		(empty = false): Step =>
		(model) =>
			Message.CompletedFetchTimeseries({
				key: model.timeseries.key ?? "",
				result: Result.succeed(anomalyTimeseries(empty)),
			}),
	seriesFailed: (): Step => (model) =>
		Message.CompletedFetchTimeseries({ key: model.timeseries.key ?? "", result: Result.fail(failure) }),
	chartEnv: (): ReadonlyArray<Step> => [
		() => Message.CompletedLoadChartRuntime(),
		() => Message.ResolvedThemeColors({ colors: COLORS }),
	],
	linked:
		(result: Result.Result<ReturnType<typeof errorIssue>, typeof failure>): Step =>
		(model) =>
			Message.CompletedFetchLinkedIssue({ key: model.linkedIssue.key ?? "", result }),
	send:
		(message: Message): Step =>
		() =>
			message,
	linkIssues:
		(issues: ReadonlyArray<ReturnType<typeof errorIssue>>): Step =>
		(model) =>
			Message.CompletedFetchLinkIssues({
				key: model.linkIssues.key ?? "",
				result: Result.succeed(issues),
			}),
}

const modelOf = (context: PageContext, list: ReadonlyArray<Step>): Model =>
	Arr.reduce(list, init({ _tag: "Anomaly", incidentId: ANOMALY_ID }, context).model, (model, step) => {
		const message = step(model)
		return message === null ? model : update(model, message, context).model
	})

const ok = (overrides: Readonly<Record<string, unknown>> = {}) =>
	steps.incident(Result.succeed(anomalyIncident(overrides)))

/** An incident with its series and the chart's runtime and colours in. */
const loaded = (overrides: Readonly<Record<string, unknown>> = {}): ReadonlyArray<Step> => [
	steps.clock(),
	ok(overrides),
	steps.series(),
	...steps.chartEnv(),
]

const LINKED = { error_issue_id: LINKED_ISSUE }

/** Each state: its name, the steps from entry, and the AI card gate. */
export const ANOMALY_STATES: ReadonlyArray<readonly [string, ReadonlyArray<Step>, "trial"?]> = [
	["loading", [steps.clock()]],
	["failed", [steps.clock(), steps.incident(Result.fail(failure))]],
	["not-found", [steps.clock(), steps.incident(Result.fail(notFound))]],
	["open", loaded()],
	["series-loading", [steps.clock(), ok()]],
	["series-failed", [steps.clock(), ok(), steps.seriesFailed(), ...steps.chartEnv()]],
	["series-empty", [steps.clock(), ok(), steps.series(true), ...steps.chartEnv()]],
	["stale", [steps.clock(ANOMALY_NOW + 30 * 86_400_000), ...Arr.drop(loaded(), 1)]],
	["resolved", loaded(RESOLVED)],
	["analyst", [steps.grants(Policy.grantsOf(["org:analyst"])), ...loaded()]],
	["analyst-linked", [steps.grants(Policy.grantsOf(["org:analyst"])), ...loaded(LINKED)]],
	["ai-card-trial", loaded(), "trial"],
	["linked-loading", loaded(LINKED)],
	["linked-failed", [...loaded(LINKED), steps.linked(Result.fail(failure))]],
	[
		"linked-loaded",
		[
			...loaded(LINKED),
			steps.linked(
				Result.succeed(
					errorIssue(LINKED_ISSUE, "CheckoutError", { message: "card declined", claimed: true }),
				),
			),
		],
	],
	["error-spike", loaded(ERROR_SPIKE)],
	["resolve-dialog", [...loaded(), steps.send(Message.ClickedResolve())]],
	["link-dialog-loading", [...loaded(), steps.send(Message.ClickedLinkIssue())]],
	["link-dialog", [...loaded(), steps.send(Message.ClickedLinkIssue()), steps.linkIssues(LINK_ISSUES)]],
	["link-dialog-empty", [...loaded(), steps.send(Message.ClickedLinkIssue()), steps.linkIssues([])]],
	[
		"link-dialog-all",
		[
			...loaded(),
			steps.send(Message.ClickedLinkIssue()),
			steps.send(Message.ToggledLinkScope()),
			steps.linkIssues(LINK_ISSUES),
		],
	],
]

describe("anomaly page baselines", () => {
	it.each(ANOMALY_STATES)("draws %s", async (name, list, gate) => {
		const context = contextOf(gate)
		const html = await foldkitHtml<Message>((h) => view(modelOf(context, list), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
