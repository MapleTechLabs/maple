// Baselines: the Foldkit AWS resource page's HTML per state, written while it still renders.
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import { resolveWindow } from "../../../../data/time-range"
import type { PageContext } from "../../../../page/contract"
import { Message } from "../../../../page/infra-integrations/aws/resource/message"
import type { Model } from "../../../../page/infra-integrations/aws/resource/model"
import { DEFAULT_PRESET, init, update } from "../../../../page/infra-integrations/aws/resource/update"
import { view } from "../../../../page/infra-integrations/aws/resource/view"
import { type Answer, AWS_RESOURCE_STATES, type AwsResourceAnswers, NOW, orgId } from "./fixture-data"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

type Step = (model: Model) => ReadonlyArray<Message>

const resultOf = <A>(answer: Answer<A>) =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

const stepsOf = (answers: AwsResourceAnswers): ReadonlyArray<Step> => {
	const search = answers.search ?? {}
	const window = resolveWindow(
		{
			startTime: search.startTime,
			endTime: search.endTime,
			preset: search.timePreset ?? DEFAULT_PRESET,
			snap: true,
			timeZone: "UTC",
		},
		NOW,
	)
	const { series, traced } = answers
	return [
		() =>
			answers.charts === false
				? []
				: [Message.CompletedLoadChartRuntime(), Message.ResolvedThemeColors({ colors: {} })],
		() => [Message.CompletedResolveWindow({ window, nowMs: NOW, mode: "Load" })],
		(model) =>
			series === undefined || model.timeseries.key === null
				? []
				: [Message.CompletedFetchTimeseries({ key: model.timeseries.key, result: resultOf(series) })],
		(model) =>
			traced === undefined || model.traced.key === null
				? []
				: [Message.CompletedFetchTraced({ key: model.traced.key, result: resultOf(traced) })],
	]
}

export const awsResourceFoldkitModel = (answers: AwsResourceAnswers): Model =>
	Arr.reduce(
		stepsOf(answers),
		init(
			{
				kind: answers.kind ?? "ecs",
				name: answers.name ?? "payments-api",
				search: answers.search ?? {},
			},
			context,
		).model,
		(model, step) =>
			Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("aws resource baselines", () => {
	it.each(AWS_RESOURCE_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(awsResourceFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
