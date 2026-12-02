// Baselines: the Foldkit pod detail's HTML per state, written while it still renders.
import type { LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import * as Frame from "../../../../page/kit/time-frame"
import { Message } from "../../../../page/infra/kubernetes/pod/message"
import type { Model } from "../../../../page/infra/kubernetes/pod/model"
import { init, update } from "../../../../page/infra/kubernetes/pod/update"
import { view } from "../../../../page/infra/kubernetes/pod/view"
import { POD_DETAIL_STATES, POD_NAME, type PodDetailAnswers, NOW, orgId, WINDOW } from "./fixture-data"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

type Step = (model: Model) => ReadonlyArray<Message>

const resultOf = <A>(
	answer: Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }>,
): Result.Result<A, LoadFailure> => ("ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed))

const stepsOf = (answers: PodDetailAnswers): ReadonlyArray<Step> => [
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
		answers.restarts === undefined
			? []
			: [
					Message.CompletedFetchRestarts({
						key: model.restarts.key ?? "",
						result: resultOf(answers.restarts),
					}),
				],
	(model) => {
		const metric = answers.metric ?? "cpu_usage"
		return answers.series === undefined
			? []
			: [
					Message.CompletedFetchSeries({
						metric,
						key: model.series[metric]?.key ?? "",
						result: resultOf(answers.series),
					}),
				]
	},
]

const modelOf = (answers: PodDetailAnswers): Model =>
	Arr.reduce(
		stepsOf(answers),
		init({ podName: POD_NAME, search: answers.search ?? {} }, context).model,
		(model, step) =>
			Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("pod detail baselines", () => {
	it.each(POD_DETAIL_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(modelOf(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
