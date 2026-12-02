// Baselines: the Foldkit Railway service page's HTML per state, written while it still renders.
import type { LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import { resolveWindow } from "../../../../data/time-range"
import type { PageContext } from "../../../../page/contract"
import { Message } from "../../../../page/infra-integrations/railway/service/message"
import type { Model } from "../../../../page/infra-integrations/railway/service/model"
import { DEFAULT_PRESET, init, update } from "../../../../page/infra-integrations/railway/service/update"
import { view } from "../../../../page/infra-integrations/railway/service/view"
import { NOW, orgId, SERVICE_ID, SERVICE_STATES, type ServiceAnswers } from "./fixture-data"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

type Step = (model: Model) => ReadonlyArray<Message>

const resultOf = <A>(
	answer: { readonly ok: A } | { readonly failed: LoadFailure },
): Result.Result<A, LoadFailure> => ("ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed))

const searchOf = (answers: ServiceAnswers) => answers.search ?? { environmentId: "env_prod" }

const stepsOf = (answers: ServiceAnswers): ReadonlyArray<Step> => {
	const search = searchOf(answers)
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
	return [
		() =>
			answers.chartEnv === true
				? [Message.CompletedLoadChartRuntime(), Message.ResolvedThemeColors({ colors: {} })]
				: [],
		() => [Message.CompletedResolveWindow({ window, nowMs: NOW, mode: "Load" })],
		(model) => [
			...(answers.services === undefined
				? []
				: [
						Message.CompletedFetchServices({
							key: model.services.key ?? "",
							result: resultOf(answers.services),
						}),
					]),
			...(answers.series === undefined
				? []
				: [
						Message.CompletedFetchTimeseries({
							key: model.timeseries.key ?? "",
							result: resultOf(answers.series),
						}),
					]),
			...(answers.traced === undefined
				? []
				: [
						Message.CompletedFetchTraced({
							key: model.traced.key ?? "",
							result: resultOf(answers.traced),
						}),
					]),
		],
	]
}

export const serviceFoldkitModel = (answers: ServiceAnswers): Model =>
	Arr.reduce(
		stepsOf(answers),
		init({ serviceId: SERVICE_ID, search: searchOf(answers) }, context).model,
		(model, step) =>
			Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("railway service baselines", () => {
	it.each(SERVICE_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(serviceFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
