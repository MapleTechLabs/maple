// Baselines: the Foldkit Team tab's HTML per state, written while it still renders.
import type { LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { FrameMessage } from "../../../../page/code-review/kit/frame"
import { Message, type Model } from "../../../../page/code-review/team/model"
import { init, update } from "../../../../page/code-review/team/update"
import { view } from "../../../../page/code-review/team/view"
import { NOW, orgId, WINDOW } from "../fixture-data"
import { type Answer, TEAM_STATES, type TeamAnswers } from "./states"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

const frame = (message: FrameMessage) => Message.GotFrameMessage({ message })

type Step = (model: Model) => ReadonlyArray<Message>

const resultOf = <A>(answer: Answer<A>): Result.Result<A, LoadFailure> =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

const stepsOf = (answers: TeamAnswers): ReadonlyArray<Step> => [
	() => [frame(FrameMessage.CompletedResolveWindow({ window: WINDOW, nowMs: NOW, mode: "Load" }))],
	(model) =>
		answers.github === undefined
			? []
			: [
					frame(
						FrameMessage.CompletedFetchGithubStatus({
							key: model.frame.githubStatus.key ?? "",
							result: resultOf(answers.github),
						}),
					),
				],
	(model) =>
		answers.team === undefined
			? []
			: [Message.CompletedFetchTeam({ key: model.team.key ?? "", result: resultOf(answers.team) })],
]

export const teamFoldkitModel = (answers: TeamAnswers): Model =>
	Arr.reduce(stepsOf(answers), init({ search: answers.search ?? {} }, context).model, (model, step) =>
		Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("code review team baselines", () => {
	it.each(TEAM_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(teamFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
