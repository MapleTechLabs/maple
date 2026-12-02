// Baselines: the Foldkit Google Cloud workload page's HTML per state, written while it still renders.
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import { resolveWindow } from "../../../../data/time-range"
import type { PageContext } from "../../../../page/contract"
import { Message, type Model } from "../../../../page/infra-integrations/gcp/workload/model"
import { DEFAULT_PRESET, init, update } from "../../../../page/infra-integrations/gcp/workload/update"
import { view } from "../../../../page/infra-integrations/gcp/workload/view"
import {
	type Answer,
	nameOf,
	NOW,
	orgId,
	searchOf,
	WORKLOAD_STATES,
	type WorkloadAnswers,
	workloadOf,
} from "./fixture-data"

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

const stepsOf = (answers: WorkloadAnswers): ReadonlyArray<Step> => {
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
			answers.charts === false
				? []
				: [Message.CompletedLoadChartRuntime(), Message.ResolvedThemeColors({ colors: {} })],
		() => [Message.CompletedResolveWindow({ window, nowMs: NOW, mode: "Load" })],
		(model) => [
			...answered(model.timeseries, answers.timeseries, (key, result) =>
				Message.CompletedFetchTimeseries({ key, result }),
			),
			...answered(model.resource, answers.resource, (key, result) =>
				Message.CompletedFetchResource({ key, result }),
			),
			...answered(model.overview, answers.overview, (key, result) =>
				Message.CompletedFetchOverview({ key, result }),
			),
			...answered(model.sqlInventory, answers.sqlInventory, (key, result) =>
				Message.CompletedFetchSqlInventory({ key, result }),
			),
			...answered(model.topQueries, answers.topQueries, (key, result) =>
				Message.CompletedFetchTopQueries({ key, result }),
			),
			...answered(model.traceSide, answers.traceSide, (key, result) =>
				Message.CompletedFetchTraceSide({ key, result }),
			),
			...answered(model.fleet, answers.fleet, (key, result) =>
				Message.CompletedFetchFleet({ key, result }),
			),
		],
		// The peek reads its spans once the statements and the trace side are in.
		(model) =>
			answered(model.statementSpans, answers.statementSpans, (key, result) =>
				Message.CompletedFetchStatementSpans({ key, result }),
			),
		() => (answers.showAll === true ? [Message.ClickedShowAllQueries()] : []),
	]
}

export const workloadFoldkitModel = (answers: WorkloadAnswers): Model =>
	Arr.reduce(
		stepsOf(answers),
		init(
			{ service: workloadOf(answers).service, name: nameOf(answers), search: searchOf(answers) },
			context,
		).model,
		(model, step) =>
			Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("google cloud workload baselines", () => {
	it.each(WORKLOAD_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(workloadFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
