// Baselines: the Foldkit Kubernetes pods list's HTML per state, written while it still renders.
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Option, Result, String as Str } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { PageContext } from "../../../../page/contract"
import * as Frame from "../../../../page/kit/time-frame"
import * as InstallModal from "../../../../page/infra/kit/install-modal"
import * as Peek from "../../../../page/infra/kubernetes/peek/message"
import { PEEK_METRICS, seriesId } from "../../../../page/infra/kubernetes/peek/model"
import { Message } from "../../../../page/infra/kubernetes/pods/message"
import type { Model } from "../../../../page/infra/kubernetes/pods/model"
import { init, update } from "../../../../page/infra/kubernetes/pods/update"
import { view } from "../../../../page/infra/kubernetes/pods/view"
import { INGEST_KEY, NOW, orgId, PEEK_KEY, PODS_STATES, type PodsAnswers, WINDOW } from "./fixture-data"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

type Step = (model: Model) => ReadonlyArray<Message>

const install = (message: InstallModal.Message) => Message.GotInstallMessage({ message })
const peek = (message: Peek.Message) => Message.GotPeekMessage({ message })

const resultOf = <A>(
	answer: Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }>,
): Result.Result<A, LoadFailure> => ("ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed))

const answered = <A>(
	answer: (Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }>) | undefined,
	message: (result: Result.Result<A, LoadFailure>) => Message,
): ReadonlyArray<Message> => (answer === undefined ? [] : [message(resultOf(answer))])

const stepsOf = (answers: PodsAnswers): ReadonlyArray<Step> => [
	() => [install(InstallModal.Message.CompletedFetchIngestKey({ result: Result.succeed(INGEST_KEY) }))],
	() => [
		peek(Peek.Message.CompletedLoadChartRuntime()),
		peek(Peek.Message.ResolvedThemeColors({ colors: {} })),
	],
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
		answered(answers.pods, (result) => Message.CompletedFetchPods({ key: model.pods.key ?? "", result })),
	(model) =>
		answered(answers.restarts, (result) =>
			Message.CompletedFetchRestarts({ key: model.restarts.key ?? "", result }),
		),
	(model) =>
		answered(answers.summary, (result) =>
			Message.CompletedFetchSummary({ key: model.summary.key ?? "", result }),
		),
	(model) =>
		answered(answers.facets, (result) =>
			Message.CompletedFetchFacets({ key: model.facets.key ?? "", result }),
		),
	(model) =>
		answered(answers.peekSummary, (result) =>
			peek(
				Peek.Message.CompletedFetchSummary({
					podKey: PEEK_KEY,
					key: model.peek.summaries[PEEK_KEY]?.key ?? "",
					result,
				}),
			),
		),
	(model) =>
		Arr.flatMap(PEEK_METRICS, (metric) => {
			const id = seriesId(PEEK_KEY, metric)
			return answered(answers.peekSeries, (result) =>
				peek(
					Peek.Message.CompletedFetchSeries({ id, key: model.peek.series[id]?.key ?? "", result }),
				),
			)
		}),
	() => (answers.isInstallOpen === true ? [install(InstallModal.Message.ClickedOpen())] : []),
]

export const podsFoldkitModel = (answers: PodsAnswers): Model =>
	Arr.reduce(stepsOf(answers), init({ search: answers.search ?? {} }, context).model, (model, step) =>
		Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

const draw = (answers: PodsAnswers) =>
	foldkitHtml<Message>((h) => view(podsFoldkitModel(answers), { context }, h))

// Code blocks draw highlighted once the highlighter has loaded; every baseline waits for it.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("pods list baselines", () => {
	it.each(PODS_STATES)("draws %s", async (name, answers) => {
		// Intended: the Foldkit setup state kept its install modal in a hidden span, which its dialog
		// portaled out of; the Effect UI dialog opens in place, so it sits beside the actions instead.
		// The peek's own hidden span carries its key listener in both, so a peeked state keeps it.
		const drawn = await draw(answers)
		const html =
			answers.search?.peek === undefined ? Str.replaceAll('<span hidden=""></span>', "")(drawn) : drawn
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
		const open = Option.getOrThrow(Arr.findFirst(PODS_STATES, ([name]) => name === "install-open"))[1]
		const closed = await draw({ ...open, isInstallOpen: false })
		// Intended: the Foldkit modal opened by a click draws its entry frame (`data-starting-style`);
		// the Effect UI one rendered open is mounted shown, with no entry transition.
		await expect(
			Str.replaceAll(' data-starting-style=""', "")(insertedBy(closed, await draw(open))),
		).toMatchFileSnapshot("__parity__/install-modal.html")
	})
})
