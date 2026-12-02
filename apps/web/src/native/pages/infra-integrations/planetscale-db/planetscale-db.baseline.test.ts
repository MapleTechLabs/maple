// Baselines: the Foldkit PlanetScale database page's HTML per state, written while it still renders.
import type { LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import { resolveWindow } from "../../../../data/time-range"
import type { PageContext } from "../../../../page/contract"
import { Message, type Model } from "../../../../page/infra-integrations/planetscale/db/model"
import { DEFAULT_PRESET, init, update } from "../../../../page/infra-integrations/planetscale/db/update"
import { view } from "../../../../page/infra-integrations/planetscale/db/view"
import { DATABASE_STATES, type DatabaseAnswers, DB, NOW, orgId } from "./fixture-data"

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

const stepsOf = (answers: DatabaseAnswers): ReadonlyArray<Step> => {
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
	const localWindow = {
		startMs: new Date(window.startTime).getTime(),
		endMs: new Date(window.endTime).getTime(),
	}
	return [
		() =>
			answers.chartEnv === true
				? [Message.CompletedLoadChartRuntime(), Message.ResolvedThemeColors({ colors: {} })]
				: [],
		() => [Message.CompletedResolveWindow({ window, localWindow, nowMs: NOW, mode: "Load" })],
		(model) => [
			...answered(answers.status, model.status.key, Message.CompletedLoadStatus),
			...answered(answers.databases, model.databases.key, Message.CompletedFetchDatabases),
		],
		(model) => answered(answers.branchStats, model.branchStats.key, Message.CompletedFetchBranchStats),
		// The scoped reads re-key as the branch resolves: answer them under their settled keys.
		(model) => [
			...answered(answers.timeseries, model.timeseries.key, Message.CompletedFetchTimeseries),
			...answered(answers.events, model.events.key, Message.CompletedFetchEvents),
			...answered(answers.insights, model.insights.key, Message.CompletedFetchInsights),
		],
	]
}

export const databaseFoldkitModel = (answers: DatabaseAnswers): Model =>
	Arr.reduce(
		stepsOf(answers),
		init({ dbName: answers.dbName ?? DB, search: answers.search ?? {} }, context).model,
		(model, step) =>
			Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("planetscale database baselines", () => {
	it.each(DATABASE_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(databaseFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
