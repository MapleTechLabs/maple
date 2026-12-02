// Baselines: the Foldkit CI tab's HTML per state, written while it still renders.
import type { LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { FrameMessage } from "../../../../page/code-review/kit/frame"
import { Message, type Model } from "../../../../page/code-review/ci/model"
import { init, update } from "../../../../page/code-review/ci/update"
import { view } from "../../../../page/code-review/ci/view"
import type { Answer } from "../analytics/states"
import { NOW, orgId, WINDOW } from "../fixture-data"
import { RUNS_CURSOR } from "./fixture-data"
import { CI_STATES, type CiAnswers } from "./states"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

const frame = (message: FrameMessage) => Message.GotFrameMessage({ message })

type Step = (model: Model) => ReadonlyArray<Message>

const resultOf = <A>(answer: Answer<A>): Result.Result<A, LoadFailure> =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

const stepsOf = (answers: CiAnswers): ReadonlyArray<Step> => [
	() => [frame(FrameMessage.CompletedResolveWindow({ window: WINDOW, nowMs: NOW, mode: "Load" }))],
	(model) =>
		answers.github === undefined
			? []
			: [
					frame(
						FrameMessage.CompletedFetchGithubStatus({
							key: model.frame.githubStatus.key ?? "",
							result: resultOf(answers.github),
						}),
					),
				],
	(model) =>
		answers.pipelines === undefined || model.pipelines.key === model.analytics.key
			? []
			: [
					Message.CompletedFetchAnalytics({
						key: model.pipelines.key ?? "",
						result: Result.succeed(answers.pipelines),
					}),
				],
	(model) =>
		answers.analytics === undefined
			? []
			: [
					Message.CompletedFetchAnalytics({
						key: model.analytics.key ?? "",
						result: resultOf(answers.analytics),
					}),
				],
	() =>
		answers.isChartReady === true
			? [Message.CompletedLoadChartRuntime(), Message.ResolvedThemeColors({ colors: {} })]
			: [],
	(model) =>
		answers.runs === undefined
			? []
			: [
					Message.CompletedFetchRuns({
						cursor: null,
						key: model.runs.key ?? "",
						result: resultOf(answers.runs),
					}),
				],
	() => (answers.next === undefined ? [] : [Message.ClickedMoreRuns({ cursor: RUNS_CURSOR })]),
	(model) =>
		answers.next === undefined || answers.next === "loading"
			? []
			: [
					Message.CompletedFetchRuns({
						cursor: RUNS_CURSOR,
						key: model.pages[RUNS_CURSOR]?.key ?? "",
						result: resultOf(answers.next),
					}),
				],
]

export const ciFoldkitModel = (answers: CiAnswers): Model =>
	Arr.reduce(stepsOf(answers), init({ search: answers.search ?? {} }, context).model, (model, step) =>
		Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("code review CI baselines", () => {
	it.each(CI_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(ciFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
