// Baselines: the Foldkit Google Cloud list's HTML per state, written while it still renders.
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import { resolveWindow } from "../../../../data/time-range"
import type { PageContext } from "../../../../page/contract"
import { Message, type Model } from "../../../../page/infra-integrations/gcp/list/model"
import { DEFAULT_PRESET, init, update } from "../../../../page/infra-integrations/gcp/list/update"
import { view } from "../../../../page/infra-integrations/gcp/list/view"
import { type Answer, GCP_LIST_STATES, type GcpListAnswers, NOW, orgId, searchOf } from "./fixture-data"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

type Step = (model: Model) => ReadonlyArray<Message>

const resultOf = <A>(answer: Answer<A>) =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

type Slot = Readonly<{ key: string | null }>

const answered = <A>(
	slot: Slot,
	answer: Answer<A> | undefined,
	make: (key: string, result: ReturnType<typeof resultOf<A>>) => Message,
) => (answer === undefined || slot.key === null ? [] : [make(slot.key, resultOf(answer))])

const stepsOf = (answers: GcpListAnswers): ReadonlyArray<Step> => {
	const search = searchOf(answers)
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
			answers.charts === false
				? []
				: [Message.CompletedLoadChartRuntime(), Message.ResolvedThemeColors({ colors: {} })],
		() => [Message.CompletedResolveWindow({ window, nowMs: NOW, locale: "en-US", mode: "Load" })],
		(model) =>
			answered(model.status, answers.status, (key, result) =>
				Message.CompletedLoadStatus({ key, result }),
			),
		// The fleet is asked for once the status says it collects.
		(model) =>
			answered(model.fleet, answers.fleet, (key, result) =>
				Message.CompletedFetchFleet({ key, result }),
			),
		// Then the view's sparklines, its Cloud SQL inventory or the resource list.
		(model) => [
			...answered(model.sparks, answers.sparks, (key, result) =>
				Message.CompletedFetchSparks({ key, result }),
			),
			...answered(model.cloudSqlInventory, answers.cloudSqlInventory, (key, result) =>
				Message.CompletedFetchCloudSqlInventory({ key, result }),
			),
			...answered(model.resources, answers.resources, (key, result) =>
				Message.CompletedFetchResources({ key, result }),
			),
		],
	]
}

export const gcpListFoldkitModel = (answers: GcpListAnswers): Model =>
	Arr.reduce(stepsOf(answers), init({ search: searchOf(answers) }, context).model, (model, step) =>
		Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("google cloud list baselines", () => {
	it.each(GCP_LIST_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(gcpListFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
