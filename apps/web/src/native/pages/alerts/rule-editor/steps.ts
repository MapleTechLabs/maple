// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The editor's interactions as plain Model steps: the update runs them, the seeds fold them. */
import {
	AlertComparator,
	AlertDestinationId,
	AlertDestinationType,
	AlertSeverity,
	AlertSignalType,
	type AlertQueryTiming,
	EscalationChainId,
} from "@maple/domain/http"
import type { V2ChatConnector } from "@maple/domain/http/v2"
import { QueryEngineAlertReducer } from "@maple/domain/query-engine"
import {
	chatDestinationForm,
	defaultDestinationForm,
	isRulePreviewReady,
} from "@maple/web-data/alerts/form-utils"
import { triggerId } from "@maple/views/ui/overlay/popup-state"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import {
	isProtectedDefault,
	previewIdentityKey,
	saveIssues,
	suggestedName,
} from "../../../../page/alerts/editor/derive"
import type { RuleForm, Tier } from "../../../../page/alerts/editor/form"
import * as F from "../../../../page/alerts/editor/form-steps"
import { AUTO_INTERVAL, INTERVAL_SELECT_ID } from "../../../../page/alerts/editor/interval"
import { SignalKind } from "../../../../page/alerts/editor/message"
import { cardOfIssue, issueFieldId } from "../../../../page/alerts/editor/summary"
import * as ChatConnect from "../../../../page/alerts/shared/chat-connect"
import type { DestinationForm } from "../../../kit/destination-dialog/form"
import { sentenceCardHeadingId } from "../../../kit/SentenceCard"
import type { RuleEditorModel as Model } from "./model"
import { editForm, switchKind, touched } from "./state"
import { REDUCER_SELECT_ID } from "./view-sql"
import { COMPARATOR_SELECT_ID } from "./view-condition"

const decodeComparator = Schema.decodeUnknownOption(AlertComparator)
const decodeReducer = Schema.decodeUnknownOption(QueryEngineAlertReducer)
const decodeSignal = Schema.decodeUnknownOption(AlertSignalType)
const decodeSeverity = Schema.decodeUnknownOption(AlertSeverity)
const decodeChainId = Schema.decodeUnknownOption(EscalationChainId)
const decodeKind = Schema.decodeUnknownOption(SignalKind)
const decodeType = Schema.decodeUnknownOption(AlertDestinationType)
const decodeId = Schema.decodeUnknownOption(AlertDestinationId)

type Timing = AlertQueryTiming | null

const tierOfSelect = (id: string): Tier | null =>
	id === F.chainSelectIdOf("warning") ? "warning" : id === F.chainSelectIdOf("critical") ? "critical" : null

/** A pick in one of the form's selects. */
export const pickSelect = (model: Model, timing: Timing, id: string, value: string): Model => {
	if (id === F.KIND_SELECT_ID)
		return Option.match(decodeKind(value), {
			onNone: () => model,
			onSome: (kind) => switchKind(model, timing, kind),
		})
	if (id === F.BREACH_MODE_SELECT_ID)
		return editForm({ ...model, isBreachWindowOpen: value === "window" }, timing, (form) =>
			F.setBreachMode(form, value),
		)
	const tier = tierOfSelect(id)
	// Leaving a tier's chain picker shows its error from then on.
	const base = tier === null ? model : touched(model, triggerId(id))
	return editForm(base, timing, (form) => {
		if (id === INTERVAL_SELECT_ID)
			return { ...form, evaluationIntervalMinutes: value === AUTO_INTERVAL ? "" : value }
		if (tier !== null) {
			if (value === F.NO_CHAIN) return F.setTierChain(form, tier, null)
			return Option.match(decodeChainId(value), {
				onNone: () => form,
				onSome: (chainId) => F.setTierChain(form, tier, chainId),
			})
		}
		if (id === COMPARATOR_SELECT_ID)
			return Option.match(decodeComparator(value), {
				onNone: () => form,
				onSome: (comparator) => ({ ...form, comparator }),
			})
		if (id === REDUCER_SELECT_ID)
			return Option.match(decodeReducer(value), {
				onNone: () => form,
				onSome: (rawQueryReducer) => ({ ...form, rawQueryReducer }),
			})
		return form
	})
}

export const pickSignal = (model: Model, timing: Timing, value: string): Model =>
	Option.match(decodeSignal(value), {
		onNone: () => model,
		onSome: (signal) =>
			model.form?.signalType === signal
				? model
				: editForm(model, timing, (form) => F.setBuiltinSignal(form, signal)),
	})

export const pickSeverity = (model: Model, timing: Timing, value: string): Model =>
	Option.match(decodeSeverity(value), {
		onNone: () => model,
		onSome: (severity) => editForm(model, timing, (form) => F.setSeverity(form, severity)),
	})

/** The default anomaly rule's scope stays empty: the server refuses any other. */
export const changeChips = (
	model: Model,
	timing: Timing,
	id: string,
	selected: ReadonlyArray<string>,
): Model =>
	isProtectedDefault(model) ? model : editForm(model, timing, (form) => F.setChips(form, id, selected))

export const pickTemplate = (model: Model, timing: Timing, id: string): Model =>
	editForm({ ...model, isTemplatesOpen: false }, timing, (form) => F.pickTemplate(form, id))

export const suggestName = (model: Model, timing: Timing): Model =>
	editForm(model, timing, (form) => ({ ...form, name: suggestedName(form) ?? form.name }))

export const pressTagKey = (model: Model, timing: Timing, key: string): Model => {
	if (key === "Backspace") {
		const last = model.form?.tags.at(-1)
		return model.tagDraft.length > 0 || last === undefined
			? model
			: editForm(model, timing, (form) => F.removeTag(form, last))
	}
	return commitTagDraft(model, timing)
}

export const commitTagDraft = (model: Model, timing: Timing): Model =>
	editForm({ ...model, tagDraft: "" }, timing, (form) => F.commitTag(form, model.tagDraft))

export const expandCard = (model: Model, card: Model["expandedCards"][number]): Model => ({
	...model,
	expandedCards: Arr.union(model.expandedCards, [card]),
})

/** One of the action bar's blockers: its card opens and its field shows the error. */
export const jumpToIssue = (model: Model, issue: string): { model: Model; focusId: string } => {
	const card = cardOfIssue(issue)
	const focusId = issueFieldId(issue) ?? sentenceCardHeadingId(card)
	return { model: touched(expandCard(model, card), focusId), focusId }
}

/** A dry run or Send test: `None` when the form cannot be previewed yet. */
export const startTest = (
	model: Model,
	isSending: boolean,
): Option.Option<{ model: Model; key: string; form: RuleForm }> => {
	const form = model.form
	if (form === null || model.test !== null || !isRulePreviewReady(form)) return Option.none()
	const key = previewIdentityKey(form)
	return Option.some({ model: { ...model, test: { kind: isSending ? "send" : "dryRun", key } }, key, form })
}

/** Whether a test answer belongs to the one in flight. */
export const isCurrentTest = (model: Model, key: string, isSending: boolean): boolean =>
	model.test !== null && model.test.key === key && (model.test.kind === "send") === isSending

/** A save press: blocked (every error shows, the first blocker's card opens), or on its way. */
export type SaveStep =
	| Readonly<{ _tag: "Blocked"; model: Model; focusId: string }>
	| Readonly<{ _tag: "Saving"; model: Model; form: RuleForm }>
	| Readonly<{ _tag: "Ignored" }>

export const pressSave = (model: Model, timing: Timing): SaveStep => {
	const form = model.form
	if (form === null || model.isSaving) return { _tag: "Ignored" }
	const first = saveIssues(form, timing, isProtectedDefault(model))[0]
	if (first !== undefined) {
		const card = cardOfIssue(first)
		return {
			_tag: "Blocked",
			model: { ...expandCard(model, card), hasAttemptedSave: true },
			focusId: issueFieldId(first) ?? sentenceCardHeadingId(card),
		}
	}
	return { _tag: "Saving", model: { ...model, isSaving: true }, form }
}

export const removeDestination = (model: Model, tier: Tier, id: AlertDestinationId): Model => {
	const left = touched(model, triggerId(F.chainSelectIdOf(tier)))
	return left.form === null
		? left
		: { ...left, autoDestinationId: null, form: F.updateTierIds(left.form, tier, F.removeId(id)) }
}

const openDialog = (model: Model, tier: Tier, form: DestinationForm): Model => ({
	...model,
	destinationTier: tier,
	destinationOpenings: model.destinationOpenings + 1,
	destinationDialog: { form, opening: model.destinationOpenings + 1 },
})

/** A pick from a tier's Add destination menu: an existing destination, a new one, or a workspace connect. */
export const pickDestinationEntry = (
	model: Model,
	tier: Tier,
	value: string,
	connectors: ReadonlyArray<V2ChatConnector>,
): Model => {
	const [kind, ...rest] = Str.split(":")(value)
	const rejoined = Arr.join(rest, ":")
	if (kind === "existing")
		return Option.match(decodeId(rejoined), {
			onNone: () => model,
			onSome: (id) =>
				model.form === null
					? model
					: { ...model, autoDestinationId: null, form: F.assignToTier(model.form, tier, id) },
		})
	if (kind === "type")
		return Option.match(decodeType(rejoined), {
			onNone: () => model,
			onSome: (type) => openDialog(model, tier, defaultDestinationForm(type)),
		})
	if (kind === "chat") {
		const [connector = "", workspaceId = ""] = rest
		return Option.match(
			Arr.findFirst(
				Arr.flatMap(connectors, (entry) => entry.workspaces),
				(candidate) => candidate.id === workspaceId,
			),
			{
				onNone: () => model,
				onSome: (workspace) => openDialog(model, tier, chatDestinationForm(connector, workspace.id)),
			},
		)
	}
	// Link a workspace in a popup first.
	if (kind === "connect") {
		const connector = Arr.findFirst(connectors, (entry) => entry.id === rejoined)
		return Option.isNone(connector) || ChatConnect.waitingFor(model.chatConnect) !== null
			? model
			: {
					...model,
					chatConnect: ChatConnect.start(model.chatConnect, connector.value),
					chatConnectMenuId: `alert-rule-add-destination-${tier}`,
				}
	}
	return model
}

/** The connectors answered: a workspace the popup just linked opens its destination dialog. */
export const connectorsAnswered = (model: Model, connectors: ReadonlyArray<V2ChatConnector>): Model =>
	Option.match(ChatConnect.linkedOf(model.chatConnect, connectors), {
		onNone: () => model,
		onSome: (linked) =>
			openDialog(
				{ ...model, chatConnect: ChatConnect.finish(model.chatConnect), chatConnectMenuId: null },
				model.chatConnectMenuId !== null && Str.endsWith("critical")(model.chatConnectMenuId)
					? "critical"
					: "warning",
				chatDestinationForm(linked.connector, linked.id),
			),
	})

/** A destination made in the dialog joins the tier that opened it. */
export const destinationCreated = (model: Model, id: AlertDestinationId): Model => ({
	...model,
	destinationDialog: null,
	autoDestinationId: model.form === null ? model.autoDestinationId : null,
	form: model.form === null ? null : F.assignToTier(model.form, model.destinationTier, id),
})
