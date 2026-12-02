// Baselines: the Foldkit Analytics tab's HTML per state, written while it still renders.
import type { LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { FrameMessage } from "../../../../page/code-review/kit/frame"
import { Message } from "../../../../page/code-review/analytics/message"
import type { Model } from "../../../../page/code-review/analytics/model"
import { init, update } from "../../../../page/code-review/analytics/update"
import { view } from "../../../../page/code-review/analytics/view"
import { NOW, orgId, WINDOW } from "../fixture-data"
import { type Answer, ANALYTICS_STATES, type AnalyticsAnswers } from "./states"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

const frame = (message: FrameMessage) => Message.GotFrameMessage({ message })

type Step = (model: Model) => ReadonlyArray<Message>

const resultOf = <A>(answer: Answer<A>): Result.Result<A, LoadFailure> =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

const stepsOf = (answers: AnalyticsAnswers): ReadonlyArray<Step> => [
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
		answers.authors === undefined || model.authors.key === model.analytics.key
			? []
			: [
					Message.CompletedFetchAnalytics({
						key: model.authors.key ?? "",
						result: Result.succeed(answers.authors),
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
	() => (answers.isReloading === true ? [frame(FrameMessage.ClickedReload())] : []),
]

export const analyticsFoldkitModel = (answers: AnalyticsAnswers): Model =>
	Arr.reduce(stepsOf(answers), init({ search: answers.search ?? {} }, context).model, (model, step) =>
		Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("code review analytics baselines", () => {
	it.each(ANALYTICS_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(analyticsFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
