// Baselines: the Foldkit service lens's HTML per state, written while it still renders.
import type { LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import * as Frame from "../../../../page/kit/time-frame"
import * as Rail from "../../../../page/infra/kubernetes/lens/rail"
import { Message } from "../../../../page/infra/kubernetes/service/message"
import type { Model } from "../../../../page/infra/kubernetes/service/model"
import { init, update } from "../../../../page/infra/kubernetes/service/update"
import { view } from "../../../../page/infra/kubernetes/service/view"
import { NOW, orgId, SERVICE_LENS_STATES, type ServiceLensAnswers, WINDOW } from "./fixture-data"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

type Step = (model: Model) => ReadonlyArray<Message>

const resultOf = <A>(
	answer: Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }>,
): Result.Result<A, LoadFailure> => ("ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed))

const rail = (message: Rail.Message) => Message.GotRailMessage({ message })

const stepsOf = (answers: ServiceLensAnswers): ReadonlyArray<Step> => [
	() => [Message.CompletedLoadChartRuntime(), Message.ResolvedThemeColors({ colors: {} })],
	() => [
		Message.GotFrameMessage({
			message: Frame.Message.CompletedResolveWindow({
				window: WINDOW,
				nowMs: NOW,
				locale: "en-US",
				mode: "Load",
			}),
		}),
	],
	(model) =>
		answers.names === undefined
			? []
			: [
					rail(
						Rail.Message.CompletedFetchNames({
							key: model.rail.names.key ?? "",
							result: resultOf(answers.names),
						}),
					),
				],
	(model) =>
		answers.workloads === undefined
			? []
			: [
					rail(
						Rail.Message.CompletedFetchWorkloads({
							key: model.rail.workloads.key ?? "",
							result: resultOf(answers.workloads),
						}),
					),
				],
	(model) =>
		answers.linked === undefined
			? []
			: [
					Message.CompletedFetchLinked({
						key: model.linked.key ?? "",
						result: resultOf(answers.linked),
					}),
				],
	(model) =>
		answers.overview === undefined
			? []
			: [
					Message.CompletedFetchOverview({
						key: model.overview.key ?? "",
						result: resultOf(answers.overview),
					}),
				],
	(model) =>
		answers.cpu === undefined
			? []
			: [
					Message.CompletedFetchCpu({
						key: model.cpu.key ?? "",
						result: Result.map(resultOf(answers.cpu), (series) => series.rows),
					}),
				],
	(model) =>
		answers.pods === undefined
			? []
			: [Message.CompletedFetchPods({ key: model.pods.key ?? "", result: resultOf(answers.pods) })],
]

export const lensModelOf = (answers: ServiceLensAnswers): Model =>
	Arr.reduce(
		stepsOf(answers),
		init(
			answers.serviceName === undefined
				? { search: answers.search ?? {} }
				: { search: answers.search ?? {}, serviceName: answers.serviceName },
			context,
		).model,
		(model, step) =>
			Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("service lens baselines", () => {
	it.each(SERVICE_LENS_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(lensModelOf(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
