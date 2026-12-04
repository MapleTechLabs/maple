// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The rule editor's Model: the draft and what the viewer did; every fetched row lives in its queries. */
import { AlertDestinationId, AlertRuleId } from "@maple/domain/http"
import * as Chart from "@maple/views/charts/chart"
import { Schema } from "effect"
import { RuleCard, RuleForm, Tier } from "./form"
import { DryRun, Notice, Status } from "./form"
import * as ChatConnect from "../../../model/alerts/shared/chat-connect"
import { DestinationForm } from "../../../kit/destination-dialog/form"

/** Preview lookback the form opens on: a week shows how often the rule would really fire. */
export const DEFAULT_PREVIEW_PRESET = "7d"

export const RuleEditorModel = Schema.Struct({
	/** `crypto.randomUUID()` for a fresh query draft, read once on entry. */
	draftId: Schema.NullOr(Schema.String),
	/** The clock the preview and lookup windows resolve against; 0 until read. */
	nowMs: Schema.Number,
	previewPreset: Schema.String,
	status: Status,
	draftKey: Schema.NullOr(Schema.String),
	form: Schema.NullOr(RuleForm),
	/** The saved rule while editing, what the diff and replay compare against. */
	savedForm: Schema.NullOr(RuleForm),
	editingRuleId: Schema.NullOr(AlertRuleId),
	/** The draft as the surface mounted with it: a field whose value differs from it reads dirty. */
	mountedForm: Schema.NullOr(RuleForm),
	notices: Schema.Array(Notice),
	isDefaultDestinationApplied: Schema.Boolean,
	/**
	 * A live alert flow reads the rule (`isFlowRouted` over the flows read), kept here so the
	 * card steps that see only the Model leave Notify alone, as Save does.
	 */
	isFlowRouted: Schema.Boolean,
	/** The destination the editor pre-selected for a new rule, until the user picks or removes one. */
	autoDestinationId: Schema.NullOr(AlertDestinationId),
	/** What the metric picker searched. */
	metricSearch: Schema.String,
	dryRun: Schema.NullOr(DryRun),
	/** The dry run or Send test in flight, keyed by the form it ran; an answer for another is dropped. */
	test: Schema.NullOr(Schema.Struct({ kind: Schema.Literals(["dryRun", "send"]), key: Schema.String })),
	isSaving: Schema.Boolean,
	/** The switch notice under the mode toggle, cleared by the next switch. */
	kindNotice: Schema.NullOr(Schema.String),
	isNotesOpen: Schema.Boolean,
	/** The sentence cards opened for editing; a card with something missing is open regardless. */
	expandedCards: Schema.Array(RuleCard),
	isBreachWindowOpen: Schema.Boolean,
	hasAttemptedSave: Schema.Boolean,
	/** The controls the user has left (by element id): each shows its error from then on. */
	touchedFields: Schema.Array(Schema.String),
	isSqlCollapsed: Schema.Boolean,
	isMessageTemplateOpen: Schema.Boolean,
	tagDraft: Schema.String,
	isTemplatesOpen: Schema.Boolean,
	/** The Add destination menus' workspace connect popup, and the menu it was started from. */
	chatConnect: ChatConnect.Model,
	chatConnectMenuId: Schema.NullOr(Schema.String),
	/** The destination dialog's form while open; `opening` keys each opening, a fresh dialog. */
	destinationDialog: Schema.NullOr(Schema.Struct({ form: DestinationForm, opening: Schema.Number })),
	destinationOpenings: Schema.Number,
	/** The tier whose "Add destination" opened the dialog: a destination made there joins it. */
	destinationTier: Tier,
	brokenLogos: Schema.Array(Schema.String),
	chart: Chart.Model,
})
export type RuleEditorModel = typeof RuleEditorModel.Type

export const ENTRY_MODEL: RuleEditorModel = {
	draftId: null,
	nowMs: 0,
	previewPreset: DEFAULT_PREVIEW_PRESET,
	status: "Loading",
	draftKey: null,
	form: null,
	savedForm: null,
	editingRuleId: null,
	mountedForm: null,
	notices: [],
	isDefaultDestinationApplied: false,
	isFlowRouted: false,
	autoDestinationId: null,
	metricSearch: "",
	dryRun: null,
	test: null,
	isSaving: false,
	kindNotice: null,
	isNotesOpen: false,
	expandedCards: [],
	isBreachWindowOpen: false,
	hasAttemptedSave: false,
	touchedFields: [],
	isSqlCollapsed: false,
	isMessageTemplateOpen: false,
	tagDraft: "",
	isTemplatesOpen: false,
	chatConnect: ChatConnect.init(),
	chatConnectMenuId: null,
	destinationDialog: null,
	destinationOpenings: 0,
	destinationTier: "warning",
	brokenLogos: [],
	chart: Chart.init(),
}
