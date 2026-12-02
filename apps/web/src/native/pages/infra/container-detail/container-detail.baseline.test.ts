// Baselines: the Foldkit container detail's HTML per state, written while it still renders.
import type { LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import * as Frame from "../../../../page/kit/time-frame"
import { Message } from "../../../../page/infra/containers/detail/message"
import type { Model } from "../../../../page/infra/containers/detail/model"
import { init, update } from "../../../../page/infra/containers/detail/update"
import { view } from "../../../../page/infra/containers/detail/view"
import {
	CONTAINER_DETAIL_STATES,
	CONTAINER_NAME,
	type ContainerDetailAnswers,
	NOW,
	orgId,
	WINDOW,
} from "./fixture-data"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

type Step = (model: Model) => ReadonlyArray<Message>

const resultOf = <A>(
	answer: Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }>,
): Result.Result<A, LoadFailure> => ("ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed))

const stepsOf = (answers: ContainerDetailAnswers): ReadonlyArray<Step> => [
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
	(model) => {
		const metric = answers.metric ?? "cpu"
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

const modelOf = (answers: ContainerDetailAnswers): Model =>
	Arr.reduce(
		stepsOf(answers),
		init({ containerName: CONTAINER_NAME, search: answers.search ?? {} }, context).model,
		(model, step) =>
			Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("container detail baselines", () => {
	it.each(CONTAINER_DETAIL_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(modelOf(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
