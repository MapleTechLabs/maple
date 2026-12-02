// Baselines: the Foldkit PlanetScale list's HTML per state, written while it still renders.
import type { LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import { resolveWindow } from "../../../../data/time-range"
import type { PageContext } from "../../../../page/contract"
import { Message, type Model } from "../../../../page/infra-integrations/planetscale/list/model"
import { DEFAULT_PRESET, init, update } from "../../../../page/infra-integrations/planetscale/list/update"
import { view } from "../../../../page/infra-integrations/planetscale/list/view"
import { NOW, orgId, PLANETSCALE_STATES, type PlanetscaleAnswers } from "./fixture-data"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

type Step = (model: Model) => ReadonlyArray<Message>
type Answer<A> = { readonly ok: A } | { readonly failed: LoadFailure }

const resultOf = <A>(answer: Answer<A>): Result.Result<A, LoadFailure> =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

const answered = <A>(
	answer: Answer<A> | undefined,
	key: string | null,
	make: (args: { key: string; result: Result.Result<A, LoadFailure> }) => Message,
): ReadonlyArray<Message> =>
	answer === undefined ? [] : [make({ key: key ?? "", result: resultOf(answer) })]

const stepsOf = (answers: PlanetscaleAnswers): ReadonlyArray<Step> => {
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
		(model) => answered(answers.status, model.status.key, Message.CompletedLoadStatus),
		(model) => [
			...answered(answers.databases, model.databases.key, Message.CompletedFetchDatabases),
			...answered(answers.stats, model.stats.key, Message.CompletedFetchStats),
		],
	]
}

export const planetscaleFoldkitModel = (answers: PlanetscaleAnswers): Model =>
	Arr.reduce(stepsOf(answers), init({ search: answers.search ?? {} }, context).model, (model, step) =>
		Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("planetscale list baselines", () => {
	it.each(PLANETSCALE_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(planetscaleFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
