// Baselines: the Foldkit Supabase project page's HTML per state, written while it still renders.
import type { LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import { resolveWindow } from "../../../../data/time-range"
import type { PageContext } from "../../../../page/contract"
import { Message } from "../../../../page/infra-integrations/supabase/project/message"
import type { Model } from "../../../../page/infra-integrations/supabase/project/model"
import { DEFAULT_PRESET, init, update } from "../../../../page/infra-integrations/supabase/project/update"
import { view } from "../../../../page/infra-integrations/supabase/project/view"
import { NOW, orgId, PROJECT_STATES, type ProjectAnswers, REF } from "./fixture-data"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

type Step = (model: Model) => ReadonlyArray<Message>
type Answer<A> = { readonly ok: A } | { readonly failed: LoadFailure }

const resultOf = <A>(answer: Answer<A>): Result.Result<A, LoadFailure> =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

/** The completion for one slot, when the state answers it. */
const answered = <A>(
	answer: Answer<A> | undefined,
	key: string | null,
	make: (args: { key: string; result: Result.Result<A, LoadFailure> }) => Message,
): ReadonlyArray<Message> =>
	answer === undefined ? [] : [make({ key: key ?? "", result: resultOf(answer) })]

const stepsOf = (answers: ProjectAnswers): ReadonlyArray<Step> => {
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
			answers.chartEnv === true
				? [Message.CompletedLoadChartRuntime(), Message.ResolvedThemeColors({ colors: {} })]
				: [],
		() => [Message.CompletedResolveWindow({ window, nowMs: NOW, mode: "Load" })],
		(model) => [
			...answered(answers.status, model.status.key, Message.CompletedLoadStatus),
			...answered(answers.projects, model.projects.key, Message.CompletedFetchProjects),
			...answered(answers.timeseries, model.timeseries.key, Message.CompletedFetchTimeseries),
			...answered(answers.traffic, model.traffic.key, Message.CompletedFetchTraffic),
			...answered(answers.topPaths, model.topPaths.key, Message.CompletedFetchTopPaths),
			...answered(answers.callers, model.callers.key, Message.CompletedFetchCallers),
			...answered(answers.issues, model.issues.key, Message.CompletedFetchIssues),
			...answered(answers.insights, model.insights.key, Message.CompletedFetchInsights),
		],
	]
}

export const projectFoldkitModel = (answers: ProjectAnswers): Model =>
	Arr.reduce(
		stepsOf(answers),
		init({ projectRef: answers.projectRef ?? REF, search: answers.search ?? {} }, context).model,
		(model, step) =>
			Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("supabase project baselines", () => {
	it.each(PROJECT_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(projectFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
