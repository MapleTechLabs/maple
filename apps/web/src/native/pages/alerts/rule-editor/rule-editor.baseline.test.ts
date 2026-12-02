// Baselines: the Foldkit rule editor's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import * as Policy from "@maple/domain/policy"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { windowMsOf } from "../../../../page/alerts/editor/derive-rows"
import { init } from "../../../../page/alerts/editor/init"
import { Message } from "../../../../page/alerts/editor/message"
import type { Model } from "../../../../page/alerts/editor/model"
import { update } from "../../../../page/alerts/editor/update"
import { view } from "../../../../page/alerts/editor/view"
import { NOW, ORG } from "../../../../page/kit/alert-test-rows"
import { DRAFT_ID, previewOf } from "./fixture-wire"
import { EDITOR_STATES, type EditorAction, type EditorAnswers, type PreviewAnswer } from "./states"

const CONTEXT: PageContext = {
	orgId: Schema.decodeSync(OrgId)(ORG),
	pinnedNamespace: null,
	timeZone: "UTC",
}

const run = (model: Model, messages: ReadonlyArray<Message>): Model =>
	Arr.reduce(messages, model, (current, message) => update(current, message, CONTEXT).model)

/** The draft's pending preview answered, if it waits on one. */
const answerPreview = (model: Model, answer: PreviewAnswer): Model => {
	const key = model.preview.key
	if (answer === undefined || key === null || model.preview.data._tag !== "Loading") return model
	const result =
		"ok" in answer
			? Result.succeed(answer.ok === "series" ? previewOf(windowMsOf(model)) : answer.ok)
			: Result.fail({ message: answer.failed })
	return run(model, [Message.CompletedFetchPreview({ key, isSaved: false, result })])
}

const act = (model: Model, action: EditorAction): Model => {
	switch (action._tag) {
		case "StartBlank":
			return run(model, [Message.ClickedStartBlank()])
		case "Expand":
			return run(model, [Message.ClickedExpandCard({ card: action.card })])
		case "Field":
			return run(model, [Message.ChangedField({ field: action.field, value: action.value })])
		case "Escalation":
			return run(model, [Message.ChangedEscalationField({ field: action.field, value: action.value })])
		case "AddCritical":
			return run(model, [Message.ClickedAddCriticalTier()])
		case "Kind":
			return run(model, [Message.ClickedSignalKind({ kind: action.kind })])
		case "Save":
			return run(model, [Message.ClickedSave()])
		case "Touch":
			return run(model, [Message.BlurredField({ id: action.id })])
		case "DryRun": {
			const pressed = run(model, [Message.ClickedDryRun()])
			const test = pressed.test
			return action.answer === undefined || test === null
				? pressed
				: run(pressed, [
						Message.CompletedTest({
							isSending: false,
							key: test.key,
							result: Result.succeed({ key: test.key, ...action.answer }),
						}),
					])
		}
		case "OpenNotes":
			return run(model, [Message.ClickedAddNotes()])
		case "ToggleTemplate":
			return run(model, [Message.ToggledMessageTemplate()])
		case "ToggleSql":
			return run(model, [Message.ToggledSqlCollapsed()])
		case "TagDraft":
			return run(model, [Message.ChangedTagDraft({ value: action.value })])
	}
}

/** The templates dialog as a native dialog draws it: settled, open or gone. */
const settled = (model: Model): Model => ({
	...model,
	templates: {
		...model.templates,
		animation: { ...model.templates.animation, transitionState: "Idle" },
	},
})

export const foldkitModelOf = (answers: EditorAnswers): Model => {
	const start = init({ _tag: "AlertsCreate", search: answers.search ?? {} }, CONTEXT).model
	const entered = run(start, [
		Message.GeneratedDraftId({ id: DRAFT_ID }),
		Message.CompletedReadClock({ nowMs: NOW }),
		Message.CompletedReadGrants({ grants: answers.grants ?? Policy.allPermissions }),
		...(answers.connectors === undefined
			? []
			: [Message.CompletedFetchConnectors({ connectors: answers.connectors })]),
		...(answers.chains === undefined
			? []
			: [Message.CompletedFetchEscalationChains({ chains: answers.chains })]),
		...(answers.destinations === undefined
			? []
			: [Message.UpdatedDestinations({ orgId: ORG, rows: answers.destinations })]),
		...(answers.incidents === undefined
			? []
			: [Message.UpdatedIncidents({ orgId: ORG, rows: answers.incidents })]),
		...(answers.rules === undefined ? [] : [Message.UpdatedRules({ orgId: ORG, rows: answers.rules })]),
		...(answers.isRulesLoadFailed === true ? [Message.FailedLoadRules({ orgId: ORG })] : []),
		...(answers.dashboards === undefined
			? []
			: answers.dashboards === "failed"
				? [Message.FailedLoadDashboards({ orgId: ORG })]
				: [Message.UpdatedSourceDashboard({ orgId: ORG, dashboards: answers.dashboards })]),
		...(answers.isChartReady === true
			? [Message.CompletedLoadChartRuntime(), Message.ResolvedThemeColors({ colors: {} })]
			: []),
	])
	const previewed = answerPreview(entered, answers.preview)
	const acted = Arr.reduce(answers.ui ?? [], previewed, act)
	return settled(answerPreview(acted, answers.editedPreview ?? answers.preview))
}

describe("alert rule editor baselines", () => {
	it.each(EDITOR_STATES)("draws %s", async (name, answers) => {
		const model = foldkitModelOf(answers)
		const html = await foldkitHtml<Message>((h) => view(model, { context: CONTEXT }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
