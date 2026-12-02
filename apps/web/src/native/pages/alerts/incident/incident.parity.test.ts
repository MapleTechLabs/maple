// Baselines: the Foldkit incident page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { Message } from "../../../../page/alerts/incident/message"
import type { Model } from "../../../../page/alerts/incident/model"
import { init, update } from "../../../../page/alerts/incident/update"
import { view } from "../../../../page/alerts/incident/view"
import { INCIDENT_ID, NOW, ORG } from "../../../../page/kit/alert-test-rows"
import { type Answer, INCIDENT_STATES, type IncidentAnswers } from "./states"

type Step = (model: Model) => ReadonlyArray<Message>

const resultOf = <A>(answer: NonNullable<Answer<A>>) =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(toLoadFailure(new Error(answer.failed)))

/** The answer to the read in `slot`, once the page has asked for it. */
const answered =
	<A>(
		answer: Answer<A>,
		keyOf: (model: Model) => string | null,
		toMessage: (key: string, result: ReturnType<typeof resultOf<A>>) => Message,
	): Step =>
	(model) => {
		const key = keyOf(model)
		return answer === undefined || key === null ? [] : [toMessage(key, resultOf(answer))]
	}

const stepsOf = (answers: IncidentAnswers): ReadonlyArray<Step> => [
	() => [Message.ReadClock({ nowMs: NOW })],
	() =>
		answers.incidents === undefined
			? []
			: [Message.UpdatedIncidents({ orgId: ORG, rows: answers.incidents })],
	() => (answers.rules === undefined ? [] : [Message.UpdatedRules({ orgId: ORG, rows: answers.rules })]),
	() =>
		answers.states === undefined ? [] : [Message.UpdatedRuleStates({ orgId: ORG, rows: answers.states })],
	() => (answers.grants === undefined ? [] : [Message.CompletedFetchSession({ grants: answers.grants })]),
	() =>
		answers.isChartReady === true
			? [Message.CompletedLoadChartRuntime(), Message.ResolvedThemeColors({ colors: {} })]
			: [],
	answered(
		answers.preview,
		(m) => m.preview.key,
		(key, result) =>
			Message.CompletedFetchPreview({
				key,
				result: Result.mapError(result, (failure) => ({ message: failure.message })),
			}),
	),
	answered(
		answers.checks,
		(m) => m.checks.key,
		(key, result) => Message.CompletedFetchChecks({ key, result }),
	),
	answered(
		answers.deliveries,
		(m) => m.deliveries.key,
		(key, result) => Message.CompletedFetchDeliveries({ key, result }),
	),
	answered(
		answers.activity,
		(m) => m.activity.key,
		(key, result) => Message.CompletedFetchActivity({ key, result }),
	),
	answered(
		answers.investigation,
		(m) => m.investigation.key,
		(key, result) => Message.CompletedFetchInvestigation({ key, result }),
	),
	answered(
		answers.escalation,
		(m) => m.escalation.key,
		(key, result) => Message.CompletedFetchEscalation({ key, result }),
	),
	answered(
		answers.silences,
		(m) => m.silences.key,
		(key, result) => Message.CompletedFetchSilences({ key, result }),
	),
	answered(
		answers.slos,
		(m) => m.slos.key,
		(key, result) => Message.CompletedFetchSlos({ key, result }),
	),
	answered(
		answers.monitors,
		(m) => m.monitors.key,
		(key, result) => Message.CompletedFetchMonitors({ key, result }),
	),
	answered(
		answers.anomaly,
		(m) => m.anomaly.key,
		(key, result) => Message.CompletedFetchAnomaly({ key, result }),
	),
	answered(
		answers.anomalyTimeseries,
		(m) => m.anomalyTimeseries.key,
		(key, result) => Message.CompletedFetchAnomalyTimeseries({ key, result }),
	),
	() =>
		answers.open === "resolve"
			? [Message.ClickedResolve()]
			: answers.open === "silence"
				? [Message.ClickedSilence()]
				: [],
]

const BASE_CONTEXT: PageContext = {
	orgId: Schema.decodeSync(OrgId)(ORG),
	pinnedNamespace: null,
	timeZone: "UTC",
}

const contextOf = (answers: IncidentAnswers): PageContext =>
	answers.aiCardGate === undefined ? BASE_CONTEXT : { ...BASE_CONTEXT, aiCardGate: answers.aiCardGate }

/** The dialogs as they draw once their entering transition has run, as a native dialog draws them. */
const settled = (model: Model): Model => ({
	...model,
	resolveDialog: {
		...model.resolveDialog,
		animation: { ...model.resolveDialog.animation, transitionState: "Idle" },
	},
	silenceDialog: {
		...model.silenceDialog,
		dialog: {
			...model.silenceDialog.dialog,
			animation: { ...model.silenceDialog.dialog.animation, transitionState: "Idle" },
		},
	},
})

const modelOf = (answers: IncidentAnswers): Model => {
	const context = contextOf(answers)
	const route = {
		_tag: "AlertIncident" as const,
		incidentId: answers.incidentId ?? INCIDENT_ID,
		search: {},
	}
	return settled(
		Arr.reduce(stepsOf(answers), init(route, context).model, (model, step) =>
			Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
		),
	)
}

describe("alert incident baselines", () => {
	it.each(INCIDENT_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) =>
			view(modelOf(answers), { context: contextOf(answers) }, h),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
