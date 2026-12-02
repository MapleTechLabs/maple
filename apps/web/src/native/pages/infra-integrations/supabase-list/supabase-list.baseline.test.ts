// Baselines: the Foldkit Supabase list's HTML per state, written while it still renders.
import type { LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import { resolveWindow } from "../../../../data/time-range"
import type { PageContext } from "../../../../page/contract"
import { Message } from "../../../../page/infra-integrations/supabase/list/message"
import type { Model } from "../../../../page/infra-integrations/supabase/list/model"
import { DEFAULT_PRESET, init, update } from "../../../../page/infra-integrations/supabase/list/update"
import { view } from "../../../../page/infra-integrations/supabase/list/view"
import { NOW, orgId, SUPABASE_STATES, type SupabaseAnswers } from "./fixture-data"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

type Step = (model: Model) => ReadonlyArray<Message>

const resultOf = <A>(
	answer: { readonly ok: A } | { readonly failed: LoadFailure },
): Result.Result<A, LoadFailure> => ("ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed))

const stepsOf = (answers: SupabaseAnswers): ReadonlyArray<Step> => {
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
		(model) => [
			...(answers.projects === undefined
				? []
				: [
						Message.CompletedFetchProjects({
							key: model.projects.key ?? "",
							result: resultOf(answers.projects),
						}),
					]),
			...(answers.issues === undefined
				? []
				: [
						Message.CompletedFetchIssues({
							key: model.issues.key ?? "",
							result: resultOf(answers.issues),
						}),
					]),
			...(answers.insights === undefined
				? []
				: [
						Message.CompletedFetchInsights({
							key: model.insights.key ?? "",
							insights: answers.insights,
						}),
					]),
		],
	]
}

export const supabaseFoldkitModel = (answers: SupabaseAnswers): Model =>
	Arr.reduce(stepsOf(answers), init({ search: answers.search ?? {} }, context).model, (model, step) =>
		Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("supabase list baselines", () => {
	it.each(SUPABASE_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(supabaseFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
