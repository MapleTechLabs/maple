// Baselines: the Foldkit workload detail's HTML per state, written while it still renders.
import type { LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import * as Frame from "../../../../page/kit/time-frame"
import { Message } from "../../../../page/infra/kubernetes/workload/message"
import { type Model, seriesId } from "../../../../page/infra/kubernetes/workload/model"
import { init, update } from "../../../../page/infra/kubernetes/workload/update"
import { view } from "../../../../page/infra/kubernetes/workload/view"
import {
	NOW,
	orgId,
	WINDOW,
	WORKLOAD_DETAIL_STATES,
	WORKLOAD_NAME,
	type WorkloadDetailAnswers,
} from "./fixture-data"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

type Step = (model: Model) => ReadonlyArray<Message>

const resultOf = <A>(
	answer: Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }>,
): Result.Result<A, LoadFailure> => ("ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed))

const stepsOf = (answers: WorkloadDetailAnswers): ReadonlyArray<Step> => [
	() => [Message.CompletedLoadChartRuntime(), Message.ResolvedThemeColors({ colors: {} })],
	() => [
		Message.GotFrameMessage({
			message: Frame.Message.CompletedResolveWindow({
				window: WINDOW,
				nowMs: NOW,
				locale: "en-US",
				mode: "Load",
			}),
		}),
	],
	() => (answers.metric === undefined ? [] : [Message.ClickedMetric({ metric: answers.metric })]),
	() => (answers.groupByPod === false ? [Message.ToggledGroupByPod({ isChecked: false })] : []),
	(model) =>
		answers.summary === undefined
			? []
			: [
					Message.CompletedFetchSummary({
						key: model.summary.key ?? "",
						result: resultOf(answers.summary),
					}),
				],
	(model) =>
		answers.pods === undefined
			? []
			: [Message.CompletedFetchPods({ key: model.pods.key ?? "", result: resultOf(answers.pods) })],
	(model) => {
		const id = seriesId(model)
		return answers.series === undefined
			? []
			: [
					Message.CompletedFetchSeries({
						id,
						key: model.series[id]?.key ?? "",
						result: resultOf(answers.series),
					}),
				]
	},
]

const modelOf = (answers: WorkloadDetailAnswers): Model =>
	Arr.reduce(
		stepsOf(answers),
		init(
			{ kind: answers.kind ?? "deployment", workloadName: WORKLOAD_NAME, search: answers.search ?? {} },
			context,
		).model,
		(model, step) =>
			Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("workload detail baselines", () => {
	it.each(WORKLOAD_DETAIL_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(modelOf(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
