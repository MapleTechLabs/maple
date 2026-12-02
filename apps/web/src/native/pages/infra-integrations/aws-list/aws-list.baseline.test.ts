// Baselines: the Foldkit AWS list's HTML per state, written while it still renders.
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import { resolveWindow } from "../../../../data/time-range"
import type { PageContext } from "../../../../page/contract"
import { Message } from "../../../../page/infra-integrations/aws/list/message"
import type { Model } from "../../../../page/infra-integrations/aws/list/model"
import { DEFAULT_PRESET, init, update } from "../../../../page/infra-integrations/aws/list/update"
import { view } from "../../../../page/infra-integrations/aws/list/view"
import { type Answer, AWS_STATES, type AwsAnswers, NOW, orgId } from "./fixture-data"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

type Step = (model: Model) => ReadonlyArray<Message>

const resultOf = <A>(answer: Answer<A>) =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

const stepsOf = (answers: AwsAnswers): ReadonlyArray<Step> => {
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
	const { status, fleet, sparks, traced } = answers
	return [
		() => [Message.CompletedResolveWindow({ window, nowMs: NOW, mode: "Load" })],
		(model) =>
			status === undefined
				? []
				: [Message.CompletedLoadStatus({ key: model.status.key ?? "", result: resultOf(status) })],
		(model) =>
			traced === undefined
				? []
				: [Message.CompletedFetchTraced({ key: model.traced.key ?? "", result: resultOf(traced) })],
		(model) =>
			fleet === undefined
				? []
				: [Message.CompletedFetchFleet({ key: model.fleet.key ?? "", result: resultOf(fleet) })],
		(model) =>
			sparks === undefined || model.sparks.key === null
				? []
				: [Message.CompletedFetchSparks({ key: model.sparks.key, result: resultOf(sparks) })],
	]
}

export const awsFoldkitModel = (answers: AwsAnswers): Model =>
	Arr.reduce(stepsOf(answers), init({ search: answers.search ?? {} }, context).model, (model, step) =>
		Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("aws list baselines", () => {
	it.each(AWS_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(awsFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
