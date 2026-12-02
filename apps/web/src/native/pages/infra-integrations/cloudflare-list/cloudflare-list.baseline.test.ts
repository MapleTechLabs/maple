// Baselines: the Foldkit Cloudflare list's HTML per state, written while it still renders.
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import { resolveWindow } from "../../../../data/time-range"
import type { PageContext } from "../../../../page/contract"
import { Message, type Model } from "../../../../page/infra-integrations/cloudflare/list/model"
import { DEFAULT_PRESET, init, update } from "../../../../page/infra-integrations/cloudflare/list/update"
import { view } from "../../../../page/infra-integrations/cloudflare/list/view"
import { type Answer, CLOUDFLARE_STATES, type CloudflareAnswers, NOW, orgId } from "./fixture-data"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

type Step = (model: Model) => ReadonlyArray<Message>

const resultOf = <A>(answer: Answer<A>) =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

const keyOf = (slot: { readonly key: string | null }) => slot.key ?? ""

const stepsOf = (answers: CloudflareAnswers): ReadonlyArray<Step> => {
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
	const { status, usage, zones, timeseries, workers, platform } = answers
	return [
		() => [Message.CompletedLoadChartRuntime(), Message.ResolvedThemeColors({ colors: {} })],
		() => [Message.CompletedResolveWindow({ window, nowMs: NOW, mode: "Load" })],
		(model) =>
			status === undefined
				? []
				: [Message.CompletedLoadStatus({ key: keyOf(model.status), result: resultOf(status) })],
		(model) =>
			usage === undefined
				? []
				: [Message.CompletedLoadUsage({ key: keyOf(model.usage), result: resultOf(usage) })],
		(model) => [
			...(zones === undefined || model.zones.key === null
				? []
				: [Message.CompletedFetchZones({ key: model.zones.key, result: resultOf(zones) })]),
			...(timeseries === undefined || model.timeseries.key === null
				? []
				: [
						Message.CompletedFetchTimeseries({
							key: model.timeseries.key,
							result: resultOf(timeseries),
						}),
					]),
			...(workers === undefined || model.workers.key === null
				? []
				: [Message.CompletedFetchWorkers({ key: model.workers.key, result: resultOf(workers) })]),
			...(platform === undefined || model.platform.key === null
				? []
				: [Message.CompletedFetchPlatform({ key: model.platform.key, result: resultOf(platform) })]),
		],
	]
}

export const cloudflareFoldkitModel = (answers: CloudflareAnswers): Model =>
	Arr.reduce(stepsOf(answers), init({ search: answers.search ?? {} }, context).model, (model, step) =>
		Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("cloudflare list baselines", () => {
	it.each(CLOUDFLARE_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(cloudflareFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
