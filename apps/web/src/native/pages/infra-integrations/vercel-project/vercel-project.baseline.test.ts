// Baselines: the Foldkit Vercel project page's HTML per state, written while it still renders.
import type { LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it, vi } from "vitest"
import { resolveWindow } from "../../../../data/time-range"
import type { PageContext } from "../../../../page/contract"
import { DEFAULT_PRESET } from "../../../../page/infra-integrations/vercel/data"
import { Message, type Model } from "../../../../page/infra-integrations/vercel/project/model"
import { init, update } from "../../../../page/infra-integrations/vercel/project/update"
import { view } from "../../../../page/infra-integrations/vercel/project/view"
import { NOW, orgId, PROJECT_ID, type ProjectAnswers, PROJECT_STATES } from "./fixture-data"

// The lab's Vercel fixtures read the clock when loaded: pin it first.
vi.hoisted(() => {
	vi.useFakeTimers({ toFake: ["Date"] })
	vi.setSystemTime(Date.UTC(2026, 9, 1, 12))
})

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
	answer === undefined || key === null ? [] : [make({ key, result: resultOf(answer) })]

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
		(model) => answered(answers.status, model.status.key, Message.CompletedLoadStatus),
		(model) => [
			...answered(answers.projects, model.projects.key, Message.CompletedFetchProjects),
			...answered(answers.buckets, model.buckets.key, Message.CompletedFetchBuckets),
			...answered(answers.latency, model.latency.key, Message.CompletedFetchLatency),
			...answered(answers.breakdown, model.breakdown.key, Message.CompletedFetchBreakdown),
			...answered(answers.detail, model.detail.key, Message.CompletedFetchDetail),
			...answered(answers.deployments, model.deployments.key, Message.CompletedFetchDeployments),
			...answered(answers.aiGateway, model.aiGateway.key, Message.CompletedFetchAiGateway),
			...answered(answers.functions, model.functions.key, Message.CompletedFetchFunctions),
			...answered(
				answers.functionSeries,
				model.functionSeries.key,
				Message.CompletedFetchFunctionSeries,
			),
			...answered(answers.dependencies, model.dependencies.key, Message.CompletedFetchDependencies),
			...answered(answers.speedInsights, model.speedInsights.key, Message.CompletedFetchSpeedInsights),
			...answered(answers.webAnalytics, model.webAnalytics.key, Message.CompletedFetchWebAnalytics),
		],
	]
}

export const projectFoldkitModel = (answers: ProjectAnswers): Model =>
	Arr.reduce(
		stepsOf(answers),
		init({ projectId: answers.projectId ?? PROJECT_ID, search: answers.search ?? {} }, context).model,
		(model, step) =>
			Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("vercel project baselines", () => {
	it.each(PROJECT_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(projectFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
