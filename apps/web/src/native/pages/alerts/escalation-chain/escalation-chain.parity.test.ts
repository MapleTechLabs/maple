// Baselines: the Foldkit escalation chain editor's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { ORG } from "../../../../page/kit/alert-test-rows"
import { Message } from "../../../../page/alerts/escalation-chain/message"
import type { Model } from "../../../../page/alerts/escalation-chain/model"
import { init, update } from "../../../../page/alerts/escalation-chain/update"
import { view } from "../../../../page/alerts/escalation-chain/view"
import { type ChainAnswers, type ChainEdit, CHAIN_STATES } from "./states"

const context: PageContext = { orgId: Schema.decodeSync(OrgId)(ORG), pinnedNamespace: null, timeZone: "UTC" }

const editMessage = (edit: ChainEdit): Message => {
	switch (edit._tag) {
		case "Name":
			return Message.ChangedName({ value: edit.value })
		case "Wait":
			return Message.ChangedWait({ key: edit.key, value: edit.value })
		case "Insert":
			return Message.ClickedInsertStep({ index: edit.index })
		case "Pick":
			return Message.GotMenuMessage({
				kind: "targets",
				key: edit.key,
				message: { _tag: "ClickedItem", index: 0, item: { kind: "Item", value: edit.value } },
			})
		case "Save":
			return Message.ClickedSave()
		case "SaveFailed":
			return Message.CompletedSave({ result: Result.fail(edit.failure) })
		case "Delete":
			return Message.ClickedDelete()
		case "ConfirmDelete":
			return Message.ClickedConfirmDelete()
		case "DeleteFailed":
			return Message.CompletedDelete({ result: Result.fail(edit.failure) })
		case "Cancel":
			return Message.ClickedCancel()
	}
}

type Step = (model: Model) => ReadonlyArray<Message>

const stepsOf = (answers: ChainAnswers): ReadonlyArray<Step> => {
	const { grants, members, schedules, destinations, rules, existing } = answers
	return [
		() => (grants === undefined ? [] : [Message.CompletedFetchSession({ orgId: ORG, grants })]),
		() =>
			members === undefined
				? []
				: [
						Message.CompletedFetchMembers({
							result:
								"ok" in members ? Result.succeed(members.ok) : Result.fail(members.failed),
						}),
					],
		() =>
			schedules === undefined
				? []
				: [
						Message.CompletedFetchSchedules({
							result:
								"ok" in schedules
									? Result.succeed(schedules.ok)
									: Result.fail(schedules.failed),
						}),
					],
		() =>
			destinations === undefined
				? []
				: [Message.UpdatedDestinations({ orgId: ORG, rows: destinations })],
		() => (rules === undefined ? [] : [Message.UpdatedRules({ orgId: ORG, rows: rules })]),
		(model) =>
			existing === undefined
				? []
				: [
						Message.CompletedFetchExisting({
							key: model.existing.key ?? "",
							result:
								"ok" in existing ? Result.succeed(existing.ok) : Result.fail(existing.failed),
						}),
					],
		() => Arr.map(answers.edits ?? [], editMessage),
	]
}

/** The dialogs as they draw once their entering transition has run, as a native dialog draws them. */
const settled = (model: Model): Model => ({
	...model,
	deleteDialog: {
		...model.deleteDialog,
		animation: { ...model.deleteDialog.animation, transitionState: "Idle" },
	},
	leaveDialog: {
		...model.leaveDialog,
		animation: { ...model.leaveDialog.animation, transitionState: "Idle" },
	},
})

const modelOf = (answers: ChainAnswers): Model => {
	const route =
		answers.chainId === undefined
			? ({ _tag: "AlertsEscalationChainNew", search: {} } as const)
			: ({ _tag: "AlertsEscalationChain", chainId: answers.chainId, search: {} } as const)
	return settled(
		Arr.reduce(stepsOf(answers), init(route, context).model, (model, step) =>
			Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
		),
	)
}

describe("escalation chain baselines", () => {
	it.each(CHAIN_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(modelOf(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
