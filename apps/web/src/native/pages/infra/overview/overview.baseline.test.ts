// Baselines: the Foldkit infra overview's HTML per state, written while it still renders.
import type { LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { Array as Arr, Effect, Option, Result, String as Str } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import * as InstallModal from "../../../../page/infra/kit/install-modal"
import { Message } from "../../../../page/infra/overview/message"
import type { Model } from "../../../../page/infra/overview/model"
import { init, update } from "../../../../page/infra/overview/update"
import { view } from "../../../../page/infra/overview/view"
import * as Frame from "../../../../page/kit/time-frame"
import {
	INGEST_KEY,
	NOW,
	orgId,
	OVERVIEW_STATES,
	type OverviewAnswers,
	settledInfra,
	WINDOW,
} from "./fixture-data"
import { SOURCE_IDS } from "./sources"

const contextOf = (answers: OverviewAnswers): PageContext => ({
	orgId,
	pinnedNamespace: null,
	timeZone: "UTC",
	infra: settledInfra(answers.integrations),
})

type Step = (model: Model) => ReadonlyArray<Message>

const install = (message: InstallModal.Message) => Message.GotInstallMessage({ message })

const resultOf = <A>(
	answer: Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }>,
): Result.Result<A, LoadFailure> => ("ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed))

const stepsOf = (answers: OverviewAnswers): ReadonlyArray<Step> => [
	() => [install(InstallModal.Message.CompletedFetchIngestKey({ result: Result.succeed(INGEST_KEY) }))],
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
		answers.presence === undefined
			? []
			: [
					Message.CompletedFetchPresence({
						key: model.presence.key ?? "",
						result: resultOf(answers.presence),
					}),
				],
	(model) =>
		Arr.flatMap(SOURCE_IDS, (source) => {
			const answer = answers.sources?.[source]
			return answer === undefined
				? []
				: [
						Message.CompletedFetchSource({
							source,
							key: model.sources[source].key ?? "",
							result: resultOf(answer),
						}),
					]
		}),
	() => (answers.isInstallOpen === true ? [install(InstallModal.Message.ClickedOpen())] : []),
]

export const overviewFoldkitModel = (answers: OverviewAnswers): Model => {
	const context = contextOf(answers)
	return Arr.reduce(
		stepsOf(answers),
		init({ search: answers.search ?? {} }, context).model,
		(model, step) =>
			Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)
}

const draw = (answers: OverviewAnswers) =>
	foldkitHtml<Message>((h) => view(overviewFoldkitModel(answers), { context: contextOf(answers) }, h))

// Code blocks draw highlighted once the highlighter has loaded; every baseline waits for it.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("infra overview baselines", () => {
	it.each(OVERVIEW_STATES)("draws %s", async (name, answers) => {
		await expect(await draw(answers)).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})

/** What opening the modal added to the page: the two differ by it alone. */
const insertedBy = (closed: string, open: string): string => {
	const start = Option.getOrElse(
		Arr.findFirstIndex(Arr.fromIterable(closed), (char, index) => char !== open[index]),
		() => closed.length,
	)
	return Str.slice(start - 1, start - 1 + open.length - closed.length)(open)
}

describe("install modal baseline", () => {
	it("draws the open modal", async () => {
		const open = Option.getOrThrow(Arr.findFirst(OVERVIEW_STATES, ([name]) => name === "install-open"))[1]
		const closed = await draw({ ...open, isInstallOpen: false })
		// Intended: the Foldkit modal opened by a click draws its entry frame (`data-starting-style`);
		// the Effect UI one rendered open is mounted shown, with no entry transition.
		await expect(
			Str.replaceAll(' data-starting-style=""', "")(insertedBy(closed, await draw(open))),
		).toMatchFileSnapshot("__parity__/install-modal.html")
	})
})
