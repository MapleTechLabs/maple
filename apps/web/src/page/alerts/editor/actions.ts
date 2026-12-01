import {
	buildRuleCreateParamsV2,
	buildRuleTestParamsV2,
	isRulePreviewReady,
} from "@maple/web-data/alerts/form-utils"
import { Array as Arr, Result } from "effect"
import { PageOutMessage } from "../../contract"
import { alertsHref } from "../../kit/alert-links"
import { sentenceCardHeadingId } from "../../kit/sentence-card"
import { FocusRuleCard, RunRuleTest, SaveRule, TrackRuleCreated } from "./command"
import { isFlowRouted, isProtectedDefault, previewIdentityKey, saveIssues } from "./derive"
import { draftTimingOf } from "./derive-rows"
import type { Message } from "./message"
import type { Model } from "./model"
import type { Return } from "./steps"
import { cardOfIssue, issueFieldId } from "./summary"

const errorToast = (title: string, description = ""): PageOutMessage =>
	PageOutMessage.RequestedToast({ type: "error", title, description })

/** A form that cannot be previewed yet says so instead of asking. */
export const runTest = (model: Model, isSending: boolean): Return => {
	const form = model.form
	if (form === null || model.test !== null) return { model }
	if (!isRulePreviewReady(form))
		return {
			model,
			outMessage: errorToast("Complete the rule name, query, and threshold before testing"),
		}
	const key = previewIdentityKey(form)
	return {
		model: { ...model, test: { kind: isSending ? "send" : "dryRun", key } },
		commands: [RunRuleTest({ key, payload: buildRuleTestParamsV2(form, isSending) })],
	}
}

export const completeTest = (model: Model, message: Extract<Message, { _tag: "CompletedTest" }>): Return => {
	const { test } = model
	if (test === null || test.key !== message.key || (test.kind === "send") !== message.isSending)
		return { model }
	const settled: Model = { ...model, test: null }
	return Result.match(message.result, {
		onSuccess: (dryRun) => ({
			model: { ...settled, dryRun },
			outMessage: PageOutMessage.RequestedToast({
				type: "success",
				title: message.isSending ? "Preview ran and sent a test notification" : "Preview updated",
				description: "",
			}),
		}),
		onFailure: (error) => ({
			model: settled,
			// A failed Send test is a delivery failure, not a preview one: say which.
			outMessage: errorToast(
				message.isSending ? "Couldn't send test notification" : "Couldn't preview rule",
				error.message,
			),
		}),
	})
}

/** The ready form as create (or update) params; success lands on `/alerts`. */
export const save = (model: Model): Return => {
	const form = model.form
	if (form === null || model.isSaving) return { model }
	const issues = saveIssues(form, draftTimingOf(model, form), isProtectedDefault(model), isFlowRouted(model))
	const first = issues[0]
	// A blocked save shows every field's error and lands on the first thing to fix.
	if (first !== undefined) {
		const card = cardOfIssue(first)
		return {
			model: {
				...model,
				hasAttemptedSave: true,
				expandedCards: Arr.union(model.expandedCards, [card]),
			},
			commands: [FocusRuleCard({ id: issueFieldId(first) ?? sentenceCardHeadingId(card) })],
		}
	}
	return {
		model: { ...model, isSaving: true },
		commands: [SaveRule({ ruleId: model.editingRuleId, payload: buildRuleCreateParamsV2(form) })],
	}
}

export const completeSave = (model: Model, message: Extract<Message, { _tag: "CompletedSave" }>): Return =>
	Result.match(message.result, {
		onSuccess: () => ({
			model: { ...model, isSaving: false },
			commands:
				model.editingRuleId === null && model.form !== null
					? [TrackRuleCreated({ signal: model.form.signalType })]
					: [],
			outMessage: PageOutMessage.RequestedNavigation({
				url: alertsHref({}, "rules"),
				isReplace: false,
				toast: {
					type: "success",
					title: model.editingRuleId === null ? "Rule created" : "Rule updated",
					description: "",
				},
			}),
		}),
		onFailure: (error) => ({
			model: { ...model, isSaving: false },
			outMessage: errorToast("Couldn't save rule", error.message),
		}),
	})
