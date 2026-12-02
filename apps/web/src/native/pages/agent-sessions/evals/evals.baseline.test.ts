// Baselines: the Foldkit Evals tab's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { EVALS_NOW_MS, EVALS_WINDOW } from "../../../../lab/agent-evals-fixture"
import { Message } from "../../../../page/agent-sessions/evals/message"
import type { Model } from "../../../../page/agent-sessions/evals/model"
import { init, update } from "../../../../page/agent-sessions/evals/update"
import { view } from "../../../../page/agent-sessions/evals/view"
import type { PageContext } from "../../../../page/contract"
import * as Frame from "../../../../page/kit/time-frame"
import { type Answer, EVALS_STATES, type EvalsAnswers } from "./states"

const orgId = Schema.decodeSync(OrgId)("org_parity")
const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC", hasLlmEvals: true }

const resultOf = <A>(answer: Answer<A>): Result.Result<A, LoadFailure> =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

type Step = (model: Model) => ReadonlyArray<Message>

const stepsOf = (answers: EvalsAnswers): ReadonlyArray<Step> => [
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
		answers.evaluators === undefined
			? []
			: [
					Message.CompletedFetchEvaluators({
						key: model.evaluators.key ?? "",
						result: resultOf(answers.evaluators),
					}),
				],
]

export const evalsFoldkitModel = (answers: EvalsAnswers): Model =>
	Arr.reduce(stepsOf(answers), init({ search: answers.search ?? {} }, context).model, (model, step) =>
		Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("agent evals baselines", () => {
	it.each(EVALS_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(evalsFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
