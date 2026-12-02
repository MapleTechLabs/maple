// Baselines: the Foldkit Railway list's HTML per state, written while it still renders.
import type { LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import { resolveWindow } from "../../../../data/time-range"
import type { PageContext } from "../../../../page/contract"
import { Message } from "../../../../page/infra-integrations/railway/list/message"
import type { Model } from "../../../../page/infra-integrations/railway/list/model"
import { DEFAULT_PRESET, init, update } from "../../../../page/infra-integrations/railway/list/update"
import { view } from "../../../../page/infra-integrations/railway/list/view"
import { NOW, orgId, RAILWAY_STATES, type RailwayAnswers } from "./fixture-data"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

type Step = (model: Model) => ReadonlyArray<Message>

const resultOf = <A>(
	answer: { readonly ok: A } | { readonly failed: LoadFailure },
): Result.Result<A, LoadFailure> => ("ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed))

const stepsOf = (answers: RailwayAnswers): ReadonlyArray<Step> => {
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
	return [
		() => [Message.CompletedResolveWindow({ window, nowMs: NOW, mode: "Load" })],
		(model) =>
			answers.status === undefined
				? []
				: [
						Message.CompletedLoadStatus({
							key: model.status.key ?? "",
							result: resultOf(answers.status),
						}),
					],
		(model) =>
			answers.services === undefined
				? []
				: [
						Message.CompletedFetchServices({
							key: model.services.key ?? "",
							result: resultOf(answers.services),
						}),
					],
	]
}

export const railwayFoldkitModel = (answers: RailwayAnswers): Model =>
	Arr.reduce(stepsOf(answers), init({ search: answers.search ?? {} }, context).model, (model, step) =>
		Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("railway list baselines", () => {
	it.each(RAILWAY_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(railwayFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
