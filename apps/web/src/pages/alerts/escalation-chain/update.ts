// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The escalation chain editor's update: each message's edit of the form, the save and the delete. */
import { triggerId } from "@maple/views/kit/overlay/popup-state.helpers"
import { Number as Num, Array as Arr, Option } from "effect"
import { CHAIN_IN_USE_CODE, CHAIN_NOT_FOUND_CODE, routingTabHref } from "../model/shared/escalation-chains"
import { LeavePage, Navigate } from "../../../app-requests"
import { RefreshEscalationChain } from "../../../queries/escalation"
import {
	canManage,
	type Context,
	editingIdOf,
	type EscalationChainDef,
	type EscalationChainModel,
	formOf,
	insertButtonId,
	isBlocking,
	menuIdOf,
	removeTargetButtonId,
} from "./def"
import {
	addTarget,
	duplicateStep,
	editStep,
	type Form,
	insertStep,
	moveStep,
	payloadOf,
	removeStep,
	removeTarget,
	targetKey,
	targetOfKey,
} from "./form"
import { DeleteChain, FocusChainElement, SaveChain } from "./messages"

type Update = Parameters<typeof EscalationChainDef.make>[0]["update"]

/** A form edit is dropped while a save is in flight, and for a viewer who may not change chains. */
const canEdit = ($: Context): boolean => !$.model.isSaving && canManage($.props, $.queries.grants)

const focus = (id: string) => FocusChainElement.make({ id })

/** A step edit: the new form and where focus goes; `null` changes nothing. */
type StepEdit = Readonly<{ form: Form; focusId: string | null }> | null

/** The form with `edit` over it, or `null` before the form exists and while editing is off. */
const editable = ($: Context, edit: (form: Form) => StepEdit): StepEdit => {
	const form = formOf($)
	return form === null || !canEdit($) ? null : edit(form)
}

/** The Model with the edit's form. */
const modelWith = (model: EscalationChainModel, edit: StepEdit): EscalationChainModel =>
	edit === null ? model : { ...model, form: edit.form }

/** The edit's focus move, if it has one. */
const focusOf = (edit: StepEdit) => (edit === null || edit.focusId === null ? [] : [focus(edit.focusId)])

const plain = (form: Form): StepEdit => ({ form, focusId: null })

/** A step that was just added: focus lands on its "Add" button, so its targets come next. */
const added = (form: Form, next: Form): StepEdit =>
	next.nextKey === form.nextKey
		? null
		: { form: next, focusId: triggerId(menuIdOf("targets", `s${form.nextKey}`)) }

/** A removed step hands focus to the step before it, or to the + that now leads the chain. */
const removed = (form: Form, key: string): StepEdit => {
	const next = removeStep(form, key)
	if (next.steps.length === form.steps.length) return null
	const index = Option.getOrElse(
		Arr.findFirstIndex(form.steps, (step) => step.key === key),
		() => 0,
	)
	const previous = index === 0 ? undefined : form.steps[Num.decrement(index)]
	return {
		form: next,
		focusId: previous === undefined ? insertButtonId(0) : triggerId(menuIdOf("actions", previous.key)),
	}
}

const stepAction = (form: Form, key: string, value: string): StepEdit => {
	switch (value) {
		case "up":
		case "down":
			return { form: moveStep(form, key, value), focusId: triggerId(menuIdOf("actions", key)) }
		case "duplicate":
			return added(form, duplicateStep(form, key))
		case "remove":
			return removed(form, key)
		default:
			return null
	}
}

/** A removed target hands focus to the chip that takes its place, or to the step's Add button after the last. */
const removedTarget = (form: Form, key: string, target: string): StepEdit => {
	const targets = Option.match(
		Arr.findFirst(form.steps, (step) => step.key === key),
		{ onNone: (): ReadonlyArray<string> => [], onSome: (step) => Arr.map(step.targets, targetKey) },
	)
	return Option.match(
		Arr.findFirstIndex(targets, (existing) => existing === target),
		{
			onNone: () => null,
			onSome: (index) => {
				const next = targets[Num.increment(index)]
				return {
					form: removeTarget(form, key, target),
					focusId:
						next === undefined
							? triggerId(menuIdOf("targets", key))
							: removeTargetButtonId(key, next),
				}
			},
		},
	)
}

/** A save or delete went through: back to Routing in place of this page, with its toast. */
const finished = (title: string) =>
	Navigate.make({
		url: routingTabHref(),
		isReplace: true,
		toast: { type: "success", title, description: "" },
	})

const DELETED = "Escalation chain deleted"

export const escalationChainUpdate: Update = {
	ClickedRetryExisting: ($) => $.run(RefreshEscalationChain.make({})),
	ChangedName: ($, { value }) => {
		const edit = editable($, (form) => plain({ ...form, name: value }))
		return $.set(modelWith($.model, edit)).run(...focusOf(edit))
	},
	ChangedDescription: ($, { value }) => {
		const edit = editable($, (form) => plain({ ...form, description: value }))
		return $.set(modelWith($.model, edit)).run(...focusOf(edit))
	},
	ChangedRepeatCount: ($, { value }) => {
		const edit = editable($, (form) => plain({ ...form, repeatCount: value }))
		return $.set(modelWith($.model, edit)).run(...focusOf(edit))
	},
	ChangedWait: ($, { key, value }) => {
		const edit = editable($, (form) =>
			plain(editStep(form, key, (step) => ({ ...step, waitMinutes: value }))),
		)
		return $.set(modelWith($.model, edit)).run(...focusOf(edit))
	},
	ClickedInsertStep: ($, { index }) => {
		const edit = editable($, (form) => added(form, insertStep(form, index)))
		return $.set(modelWith($.model, edit)).run(...focusOf(edit))
	},
	PickedStepTarget: ($, { key, value }) =>
		Option.match(targetOfKey(value), {
			onNone: () => $.model,
			onSome: (target) => {
				const edit = editable($, (form) => plain(addTarget(form, key, target)))
				return $.set(modelWith($.model, edit)).run(...focusOf(edit))
			},
		}),
	PickedStepAction: ($, { key, value }) => {
		const edit = editable($, (form) => stepAction(form, key, value))
		return $.set(modelWith($.model, edit)).run(...focusOf(edit))
	},
	ClickedRemoveTarget: ($, { key, target }) => {
		const edit = editable($, (form) => removedTarget(form, key, target))
		return $.set(modelWith($.model, edit)).run(...focusOf(edit))
	},
	ClickedSave: ($) => {
		const form = formOf($)
		if (form === null || !canEdit($)) return $.model
		return Option.match(payloadOf(form), {
			onNone: () => $.evolve({ form, isShowingErrors: true }),
			onSome: (payload) =>
				$.evolve({ form, isSaving: true, isShowingErrors: true, saveFailure: null }).run(
					SaveChain.make({ editingId: editingIdOf($.props), payload }),
				),
		})
	},
	// The page stays saving until it is gone: its guard stays down on the way out.
	SucceededSaveChain: ($) =>
		$.run(
			finished(editingIdOf($.props) === null ? "Escalation chain created" : "Escalation chain saved"),
		),
	FailedSaveChain: ($, { failure }) => $.evolve({ isSaving: false, saveFailure: failure }),
	ClickedDelete: ($) =>
		editingIdOf($.props) === null || !canManage($.props, $.queries.grants)
			? $.model
			: $.evolve({ isDeleteOpen: true, deleteError: null }),
	// A delete in flight holds the dialog open.
	RequestedCloseDeleteDialog: ($) =>
		$.model.isDeleting ? $.model : $.evolve({ isDeleteOpen: false, deleteError: null }),
	ClickedConfirmDelete: ($) => {
		const chainId = editingIdOf($.props)
		return chainId === null || $.model.isDeleting || !canManage($.props, $.queries.grants)
			? $.model
			: $.evolve({ isDeleting: true, deleteError: null }).run(DeleteChain.make({ chainId }))
	},
	SucceededDeleteChain: ($) => $.run(finished(DELETED)),
	FailedDeleteChain: ($, { failure }) => {
		// Someone else deleted it first: the outcome the viewer asked for.
		if (failure.code === CHAIN_NOT_FOUND_CODE) return $.run(finished(DELETED))
		// A rule took the chain since this page read it: read it again, so the dialog lists the
		// rule and holds its Delete.
		return failure.code === CHAIN_IN_USE_CODE
			? $.evolve({
					isDeleting: false,
					deleteError:
						"An alert rule still starts this chain. Remove it from the rule's severity tiers first.",
				}).run(RefreshEscalationChain.make({}))
			: $.evolve({ isDeleting: false, deleteError: failure.message })
	},
	ClickedCancel: ($) =>
		isBlocking($)
			? $.evolve({ isLeaveOpen: true, pendingLeaveUrl: routingTabHref() })
			: $.run(Navigate.make({ url: routingTabHref(), isReplace: false })),
	BlockedNavigation: ($, { url }) => $.evolve({ isLeaveOpen: true, pendingLeaveUrl: url }),
	RequestedCloseLeaveDialog: ($) => $.evolve({ isLeaveOpen: false, pendingLeaveUrl: null }),
	ClickedDiscard: ($) =>
		$.evolve({ isLeaveOpen: false }).run(
			LeavePage.make({ url: $.model.pendingLeaveUrl ?? routingTabHref(), isReplace: false }),
		),
	FailedLoadProviderLogo: ($, { type }) =>
		Arr.contains($.model.brokenLogos, type)
			? $.model
			: $.evolve({ brokenLogos: (logos) => [...logos, type] }),
}
