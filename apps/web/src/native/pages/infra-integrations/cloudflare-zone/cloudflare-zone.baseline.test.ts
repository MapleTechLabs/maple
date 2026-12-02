// Baselines: the Foldkit Cloudflare zone page's HTML per state, written while it still renders.
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import { resolveWindow } from "../../../../data/time-range"
import type { PageContext } from "../../../../page/contract"
import { Message, type Model } from "../../../../page/infra-integrations/cloudflare/zone/model"
import { DEFAULT_PRESET, init, update } from "../../../../page/infra-integrations/cloudflare/zone/update"
import { view } from "../../../../page/infra-integrations/cloudflare/zone/view"
import { type Answer, NOW, orgId, ZONE, ZONE_STATES, type ZoneAnswers } from "./fixture-data"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

type Step = (model: Model) => ReadonlyArray<Message>

const resultOf = <A>(answer: Answer<A>) =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

type Slot = Readonly<{ key: string | null }>

const answered = <A>(
	slot: Slot,
	answer: Answer<A> | undefined,
	make: (key: string, result: ReturnType<typeof resultOf<A>>) => Message,
) => (answer === undefined || slot.key === null ? [] : [make(slot.key, resultOf(answer))])

const stepsOf = (answers: ZoneAnswers): ReadonlyArray<Step> => {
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
		() =>
			answers.charts === false
				? []
				: [Message.CompletedLoadChartRuntime(), Message.ResolvedThemeColors({ colors: {} })],
		() => [Message.CompletedResolveWindow({ window, nowMs: NOW, mode: "Load" })],
		(model) => [
			...(answers.status === undefined
				? []
				: [
						Message.CompletedLoadStatus({
							key: model.status.key ?? "",
							result: resultOf(answers.status),
						}),
					]),
			...answered(model.detail, answers.detail, (key, result) =>
				Message.CompletedFetchDetail({ key, result }),
			),
			...answered(model.dns, answers.dns, (key, result) => Message.CompletedFetchDns({ key, result })),
			...answered(model.security, answers.security, (key, result) =>
				Message.CompletedFetchSecurity({ key, result }),
			),
			...answered(model.facets, answers.facets, (key, result) =>
				Message.CompletedFetchFacets({ key, result }),
			),
			...answered(model.zones, answers.zones, (key, result) =>
				Message.CompletedFetchZones({ key, result }),
			),
		],
		// The breakdown is asked for once the detail shows traffic.
		(model) =>
			answered(model.breakdown, answers.breakdown, (key, result) =>
				Message.CompletedFetchBreakdown({ key, result }),
			),
	]
}

export const zoneFoldkitModel = (answers: ZoneAnswers): Model =>
	Arr.reduce(
		stepsOf(answers),
		init({ zoneName: ZONE, search: answers.search ?? {} }, context).model,
		(model, step) =>
			Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("cloudflare zone baselines", () => {
	it.each(ZONE_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(zoneFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
