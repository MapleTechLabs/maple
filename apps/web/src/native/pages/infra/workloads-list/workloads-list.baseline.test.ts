// Baselines: the Foldkit Kubernetes workloads list's HTML per state, written while it still renders.
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Option, Result, String as Str } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { PageContext } from "../../../../page/contract"
import * as Frame from "../../../../page/kit/time-frame"
import * as InstallModal from "../../../../page/infra/kit/install-modal"
import { Message } from "../../../../page/infra/kubernetes/workloads/message"
import type { Model } from "../../../../page/infra/kubernetes/workloads/model"
import { init, update } from "../../../../page/infra/kubernetes/workloads/update"
import { view } from "../../../../page/infra/kubernetes/workloads/view"
import {
	infraSurfacesOf,
	INGEST_KEY,
	WORKLOADS_STATES,
	type WorkloadsAnswers,
	NOW,
	orgId,
	WINDOW,
} from "./fixture-data"

const contextOf = (answers: WorkloadsAnswers): PageContext =>
	answers.presence === undefined
		? { orgId, pinnedNamespace: null, timeZone: "UTC" }
		: {
				orgId,
				pinnedNamespace: null,
				timeZone: "UTC",
				infra: { ...infraSurfacesOf(answers.presence), remembered: undefined },
			}

type Step = (model: Model) => ReadonlyArray<Message>

const install = (message: InstallModal.Message) => Message.GotInstallMessage({ message })

const resultOf = <A>(
	answer: Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }>,
): Result.Result<A, LoadFailure> => ("ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed))

const stepsOf = (answers: WorkloadsAnswers): ReadonlyArray<Step> => [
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
		answers.workloads === undefined
			? []
			: [
					Message.CompletedFetchWorkloads({
						key: model.workloads.key ?? "",
						result: resultOf(answers.workloads),
					}),
				],
	(model) =>
		answers.facets === undefined
			? []
			: [
					Message.CompletedFetchFacets({
						key: model.facets.key ?? "",
						result: resultOf(answers.facets),
					}),
				],
	() => (answers.isInstallOpen === true ? [install(InstallModal.Message.ClickedOpen())] : []),
]

export const workloadsFoldkitModel = (answers: WorkloadsAnswers): Model => {
	const context = contextOf(answers)
	return Arr.reduce(
		stepsOf(answers),
		init({ search: answers.search ?? {} }, context).model,
		(model, step) =>
			Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)
}

const draw = (answers: WorkloadsAnswers) =>
	foldkitHtml<Message>((h) => view(workloadsFoldkitModel(answers), { context: contextOf(answers) }, h))

// Code blocks draw highlighted once the highlighter has loaded; every baseline waits for it.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("workloads list baselines", () => {
	it.each(WORKLOADS_STATES)("draws %s", async (name, answers) => {
		// Intended: the Foldkit setup state kept its install modal in a hidden span, which its dialog
		// portaled out of; the Effect UI dialog opens in place, so it sits beside the actions instead.
		const html = Str.replaceAll('<span hidden=""></span>', "")(await draw(answers))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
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
		const open = Option.getOrThrow(
			Arr.findFirst(WORKLOADS_STATES, ([name]) => name === "install-open"),
		)[1]
		const closed = await draw({ ...open, isInstallOpen: false })
		// Intended: the Foldkit modal opened by a click draws its entry frame (`data-starting-style`);
		// the Effect UI one rendered open is mounted shown, with no entry transition.
		await expect(
			Str.replaceAll(' data-starting-style=""', "")(insertedBy(closed, await draw(open))),
		).toMatchFileSnapshot("__parity__/install-modal.html")
	})
})
