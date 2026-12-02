// Baselines: the Foldkit Vercel list's HTML per state, written while it still renders.
import type { LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it, vi } from "vitest"
import { resolveWindow } from "../../../../data/time-range"
import type { PageContext } from "../../../../page/contract"
import { DEFAULT_PRESET } from "../../../../page/infra-integrations/vercel/data"
import { Message, type Model } from "../../../../page/infra-integrations/vercel/list/model"
import { init, update } from "../../../../page/infra-integrations/vercel/list/update"
import { view } from "../../../../page/infra-integrations/vercel/list/view"
import { NOW, orgId, type VercelAnswers, VERCEL_STATES } from "./fixture-data"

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

const stepsOf = (answers: VercelAnswers): ReadonlyArray<Step> => {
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
		(model) => answered(answers.projects, model.projects.key, Message.CompletedFetchProjects),
		(model) => [
			...answered(answers.buckets, model.buckets.key, Message.CompletedFetchBuckets),
			...answered(answers.latency, model.latency.key, Message.CompletedFetchLatency),
			...answered(answers.aiGateway, model.aiGateway.key, Message.CompletedFetchAiGateway),
			...answered(answers.deployments, model.deployments.key, Message.CompletedFetchDeployments),
			...answered(answers.speedInsights, model.speedInsights.key, Message.CompletedFetchSpeedInsights),
			...answered(answers.webAnalytics, model.webAnalytics.key, Message.CompletedFetchWebAnalytics),
		],
	]
}

export const vercelFoldkitModel = (answers: VercelAnswers): Model =>
	Arr.reduce(stepsOf(answers), init({ search: answers.search ?? {} }, context).model, (model, step) =>
		Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("vercel list baselines", () => {
	it.each(VERCEL_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(vercelFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
