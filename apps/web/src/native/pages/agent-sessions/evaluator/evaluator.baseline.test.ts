// Baselines: the Foldkit evaluator page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { EVALS_NOW_MS, EVALS_WINDOW } from "../../../../lab/agent-evals-fixture"
import { Message } from "../../../../page/agent-sessions/evaluator/message"
import type { Model } from "../../../../page/agent-sessions/evaluator/model"
import { init, update } from "../../../../page/agent-sessions/evaluator/update"
import { view } from "../../../../page/agent-sessions/evaluator/view"
import type { PageContext } from "../../../../page/contract"
import * as Frame from "../../../../page/kit/time-frame"
import { EVALUATOR_STATES, type EvaluatorAnswers } from "./states"
import type { Answer } from "../evals/states"

const orgId = Schema.decodeSync(OrgId)("org_parity")
const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC", hasLlmEvals: true }

const resultOf = <A>(answer: Answer<A>): Result.Result<A, LoadFailure> =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

type Step = (model: Model) => ReadonlyArray<Message>

const stepsOf = (answers: EvaluatorAnswers): ReadonlyArray<Step> => [
	() => [
		Message.GotFrameMessage({
			message: Frame.Message.CompletedResolveWindow({
				window: EVALS_WINDOW,
				nowMs: EVALS_NOW_MS,
				locale: "en-US",
				mode: "Load",
			}),
		}),
	],
	(model) =>
		answers.detail === undefined
			? []
			: [
					Message.CompletedFetchDetail({
						key: model.detail.key ?? "",
						result: resultOf(answers.detail),
					}),
				],
]

export const evaluatorFoldkitModel = (answers: EvaluatorAnswers): Model =>
	Arr.reduce(
		stepsOf(answers),
		init({ name: "faithfulness", search: answers.search ?? {} }, context).model,
		(model, step) =>
			Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("agent evaluator baselines", () => {
	it.each(EVALUATOR_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(evaluatorFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
