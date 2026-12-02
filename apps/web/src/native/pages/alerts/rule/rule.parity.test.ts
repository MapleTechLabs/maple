// Baselines: the Foldkit rule page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { AlertRuleId } from "@maple/domain/http"
import { formatWarehouseDateTime } from "@maple/query-engine"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { Message } from "../../../../page/alerts/rule/message"
import type { Model } from "../../../../page/alerts/rule/model"
import { init, update } from "../../../../page/alerts/rule/update"
import { view } from "../../../../page/alerts/rule/view"
import { NOW, ORG, ruleId } from "../../../../page/kit/alert-test-rows"
import { type Answer, RULE_STATES, type RuleAnswers } from "./states"

type Step = (model: Model) => ReadonlyArray<Message>

const resultOf = <A>(answer: NonNullable<Answer<A>>) =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(toLoadFailure(new Error(answer.failed)))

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

const windowOf = (answers: RuleAnswers) =>
	answers.search?.startTime !== undefined && answers.search.endTime !== undefined
		? { startTime: answers.search.startTime, endTime: answers.search.endTime }
		: { startTime: formatWarehouseDateTime(NOW - 24 * 3_600_000), endTime: formatWarehouseDateTime(NOW) }

const stepsOf = (answers: RuleAnswers): ReadonlyArray<Step> => {
	const ui = answers.ui ?? {}
	return [
		() => [
			Message.CompletedResolveWindow({ window: windowOf(answers), nowMs: NOW, mode: "Load" }),
			Message.ReadDiagnosisClock({ nowMs: NOW }),
		],
		() =>
			answers.rules === undefined ? [] : [Message.UpdatedRules({ orgId: ORG, rows: answers.rules })],
		() =>
			answers.states === undefined
				? []
				: [Message.UpdatedRuleStates({ orgId: ORG, rows: answers.states })],
		() =>
			answers.incidents === undefined
				? []
				: [Message.UpdatedIncidents({ orgId: ORG, rows: answers.incidents })],
		() =>
			answers.destinations === undefined
				? []
				: [Message.UpdatedDestinations({ orgId: ORG, rows: answers.destinations })],
		() =>
			answers.grants === undefined ? [] : [Message.CompletedFetchSession({ grants: answers.grants })],
		() =>
			answers.isChartReady === true
				? [Message.CompletedLoadChartRuntime(), Message.ResolvedThemeColors({ colors: {} })]
				: [],
		answered(
			answers.deliveries,
			(m) => m.deliveries.key,
			(key, result) => Message.CompletedFetchDeliveries({ key, result }),
		),
		answered(
			answers.checks,
			(m) => m.checks.key,
			(key, result) => Message.CompletedFetchChecks({ key, result }),
		),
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
			answers.silences,
			(m) => m.silences.key,
			(key, result) => Message.CompletedFetchSilences({ key, result }),
		),
		() => [
			...(ui.stateFilter === undefined ? [] : [Message.ClickedStateFilter({ filter: ui.stateFilter })]),
			...(ui.checkStatusFilter === undefined
				? []
				: [Message.ClickedCheckStatusFilter({ filter: ui.checkStatusFilter })]),
			...(ui.signalSource === undefined
				? []
				: [Message.ClickedSignalSource({ source: ui.signalSource })]),
			...(ui.isShowingAllStages === true ? [Message.ClickedShowAllStages()] : []),
			...(ui.bucket === undefined
				? []
				: [
						Message.ClickedRailBucket({ index: ui.bucket.index }),
						Message.CompletedFetchBucketChecks({
							request: 1,
							result: Result.succeed(ui.bucket.checks),
						}),
					]),
		],
		// The header says whether the panel is open; a click sets the opposite.
		() =>
			ui.isDiagnosisOpen === undefined
				? []
				: [Message.ClickedDiagnosisHeader({ isOpen: !ui.isDiagnosisOpen })],
		() => (answers.open === "silence" ? [Message.ClickedSilence()] : []),
	]
}

const CONTEXT: PageContext = {
	orgId: Schema.decodeSync(OrgId)(ORG),
	pinnedNamespace: null,
	timeZone: "UTC",
}

export const ruleIdOf = (answers: RuleAnswers) =>
	Schema.decodeSync(AlertRuleId)(answers.ruleId ?? ruleId(answers.ruleN ?? 2))

const modelOf = (answers: RuleAnswers): Model => {
	const route = { _tag: "AlertRule" as const, ruleId: ruleIdOf(answers), search: answers.search ?? {} }
	return Arr.reduce(stepsOf(answers), init(route, CONTEXT).model, (model, step) =>
		Arr.reduce(step(model), model, (current, message) => update(current, message, CONTEXT).model),
	)
}

describe("alert rule baselines", () => {
	it.each(RULE_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(modelOf(answers), { context: CONTEXT }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
