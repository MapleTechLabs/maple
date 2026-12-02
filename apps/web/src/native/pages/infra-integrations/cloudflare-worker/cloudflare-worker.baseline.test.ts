// Baselines: the Foldkit Cloudflare Worker page's HTML per state, written while it still renders.
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import { resolveWindow } from "../../../../data/time-range"
import type { PageContext } from "../../../../page/contract"
import { Message, type Model } from "../../../../page/infra-integrations/cloudflare/worker/model"
import { DEFAULT_PRESET, init, update } from "../../../../page/infra-integrations/cloudflare/worker/update"
import { view } from "../../../../page/infra-integrations/cloudflare/worker/view"
import { type Answer, NOW, orgId, SCRIPT, WORKER_STATES, type WorkerAnswers } from "./fixture-data"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

type Step = (model: Model) => ReadonlyArray<Message>

const resultOf = <A>(answer: Answer<A>) =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

const stepsOf = (answers: WorkerAnswers): ReadonlyArray<Step> => {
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
	const { status, detail, workers, platform, releases } = answers
	return [
		() =>
			answers.charts === false
				? []
				: [Message.CompletedLoadChartRuntime(), Message.ResolvedThemeColors({ colors: {} })],
		() => [Message.CompletedResolveWindow({ window, nowMs: NOW, mode: "Load" })],
		(model) => [
			...(status === undefined
				? []
				: [Message.CompletedLoadStatus({ key: model.status.key ?? "", result: resultOf(status) })]),
			...(detail === undefined || model.detail.key === null
				? []
				: [Message.CompletedFetchDetail({ key: model.detail.key, result: resultOf(detail) })]),
			...(workers === undefined || model.workers.key === null
				? []
				: [Message.CompletedFetchWorkers({ key: model.workers.key, result: resultOf(workers) })]),
			...(platform === undefined || model.platform.key === null
				? []
				: [Message.CompletedFetchPlatform({ key: model.platform.key, result: resultOf(platform) })]),
			...(releases === undefined || model.releases.key === null
				? []
				: [Message.CompletedFetchReleases({ key: model.releases.key, result: resultOf(releases) })]),
		],
	]
}

export const workerFoldkitModel = (answers: WorkerAnswers): Model =>
	Arr.reduce(
		stepsOf(answers),
		init({ scriptName: answers.scriptName ?? SCRIPT, search: answers.search ?? {} }, context).model,
		(model, step) =>
			Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("cloudflare worker baselines", () => {
	it.each(WORKER_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(workerFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
