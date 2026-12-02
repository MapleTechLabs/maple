// Baselines: the Foldkit SLO page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { NOW, ORG } from "../../../../page/kit/alert-test-rows"
import { Message } from "../../../../page/alerts/slo/message"
import type { Model } from "../../../../page/alerts/slo/model"
import { init, update } from "../../../../page/alerts/slo/update"
import { view } from "../../../../page/alerts/slo/view"
import { CHECKOUT, publicSloId, type SloAnswers, SLO_STATES } from "./states"

const context: PageContext = { orgId: Schema.decodeSync(OrgId)(ORG), pinnedNamespace: null, timeZone: "UTC" }

const result = <A, E>(answer: Readonly<{ ok: A }> | Readonly<{ failed: E }>) =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

type Step = (model: Model) => ReadonlyArray<Message>

const stepsOf = (answers: SloAnswers): ReadonlyArray<Step> => {
	const { grants, slo, status, history, destinations, incidents } = answers
	return [
		() => [Message.ReadClock({ nowMs: NOW })],
		() => (grants === undefined ? [] : [Message.CompletedFetchSession({ orgId: ORG, grants })]),
		(model) =>
			slo === undefined
				? []
				: [Message.CompletedFetchSlo({ key: model.slo.key ?? "", result: result(slo) })],
		(model) =>
			status === undefined
				? []
				: [Message.CompletedFetchStatus({ key: model.status.key ?? "", result: result(status) })],
		(model) =>
			history === undefined
				? []
				: [Message.CompletedFetchHistory({ key: model.history.key ?? "", result: result(history) })],
		() =>
			destinations === undefined
				? []
				: [Message.UpdatedDestinations({ orgId: ORG, rows: destinations })],
		() =>
			incidents === undefined
				? []
				: incidents === "failed"
					? [Message.FailedLoadIncidents({ orgId: ORG })]
					: [Message.UpdatedIncidents({ orgId: ORG, rows: incidents })],
		() =>
			Arr.map(answers.edits ?? [], (edit) =>
				edit === "toggle"
					? Message.ClickedToggleAlerting()
					: edit === "delete"
						? Message.ClickedDelete()
						: Message.ClickedConfirmDelete(),
			),
	]
}

/** The charts as the answers have them, and the dialog settled, as a native dialog draws it. */
const settled = (model: Model, answers: SloAnswers): Model => ({
	...model,
	chartRuntime:
		answers.charts === "ready"
			? ChartRuntime.Ready()
			: answers.charts === "failed"
				? ChartRuntime.Failed({ reason: "offline" })
				: model.chartRuntime,
	themeColors: answers.charts === "ready" ? {} : model.themeColors,
	deleteDialog: {
		...model.deleteDialog,
		animation: { ...model.deleteDialog.animation, transitionState: "Idle" },
	},
})

const modelOf = (answers: SloAnswers): Model => {
	const rawSloId =
		answers.rawSloId ??
		(answers.slo !== undefined && "ok" in answers.slo
			? publicSloId(answers.slo.ok)
			: publicSloId(CHECKOUT))
	return settled(
		Arr.reduce(
			stepsOf(answers),
			init({ _tag: "AlertsSlo", sloId: rawSloId, search: {} }, context).model,
			(model, step) =>
				Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
		),
		answers,
	)
}

describe("SLO page baselines", () => {
	it.each(SLO_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(modelOf(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
