// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Google Cloud's card state and messages, as `page/infra-integrations/gcp/integration/gcp.ts`: the
 * usage band's filter, the removal dialogs, the cleanup list and the configure wizard (Edit data,
 * Method, Set up) for one connection. The card owns `open` for every dialog it draws.
 */
import { UiSchema } from "@effect/ui"
import { V2GcpConnector } from "@maple/domain/http/v2"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as Field from "@maple/views/kit/Field"
import { GcpScopeType } from "@maple/primitives"
import { FlowSpec } from "../../sources/connect/flow"
import { GcpLogRuntime } from "@maple/primitives"
import { Array as Arr, Option, Schema } from "effect"
import { gcpLogFilterChoice } from "../../../../page/infra-integrations/gcp/connector-state"
import { flagsOf } from "../../../../page/infra-integrations/gcp/integration/gcp-configure"
import {
	ApplyOpened,
	Capability,
	GcpFlags,
	LogFilterDraft,
	SetupMethod,
} from "../../../../page/infra-integrations/gcp/integration/gcp-configure-schema"
import { RemovedConnector } from "../../../../page/infra-integrations/gcp/integration/gcp-schema"
import { TimeWindow } from "../../../../data/time-range"

export const GcpConfigure = Schema.Struct({
	/** The connection's id, as the status lists it. */
	id: Schema.String,
	/** Bumped on every open: a write's result only drives the wizard it was sent from. */
	opens: Schema.Number,
	/** Not saved: the script is asked for with it. Reopening starts over. */
	filter: LogFilterDraft,
	isFilterOpen: Schema.Boolean,
	chooseFlags: GcpFlags,
	/** What was just saved, shown over the status until a newer read lists the connection. */
	asked: Schema.NullOr(GcpFlags),
	/** The run step, once entered: when, and the report on record then. */
	opened: Schema.NullOr(ApplyOpened),
	isConfirmOpen: Schema.Boolean,
	isSaving: Schema.Boolean,
	isScriptExpanded: Schema.Boolean,
	/** The Method step or the data step, while `opened` is null. */
	connectionStage: Schema.Literals(["choose", "method"]),
	method: SetupMethod,
	/** Whether a run was asked for when the data step was left; null before. */
	rerun: Schema.NullOr(Schema.Boolean),
	/** Whether logs were confirmed when the Set up step opened. */
	sinkExisted: Schema.Boolean,
	/** The open console step; untouched, the first one is. */
	manualOpen: Schema.NullOr(Schema.String),
	isManualTouched: Schema.Boolean,
	isPromptShown: Schema.Boolean,
	promptCopied: Schema.NullOr(Schema.Boolean),
	isConfirmingRemoval: Schema.Boolean,
})
export type GcpConfigure = typeof GcpConfigure.Type

export const GcpDisconnect = Schema.Struct({
	id: Schema.String,
	/** "Read the script", in the cleanup dialog. */
	isScriptShown: Schema.Boolean,
	isPending: Schema.Boolean,
})
export type GcpDisconnect = typeof GcpDisconnect.Type

/** `/sources/new`'s new connection: the scope typed, what it collects, the create and what it made. */
export const GcpDraft = Schema.Struct({
	scopeType: GcpScopeType,
	scopeId: Field.Model,
	hostProjectId: Field.Model,
	newFlags: GcpFlags,
	isCreating: Schema.Boolean,
	createError: Schema.NullOr(Schema.String),
	/** The connection this visit created, until the status lists it. */
	created: Schema.NullOr(V2GcpConnector),
})
export type GcpDraft = typeof GcpDraft.Type

export const initGcpDraft = (): GcpDraft => ({
	scopeType: "project",
	scopeId: Field.init(),
	hostProjectId: Field.init(),
	newFlags: { logs_enabled: true, metrics_enabled: true, security_enabled: false },
	isCreating: false,
	createError: null,
	created: null,
})

/** The wizard state the flow's shared pieces read (filter, method, setup) before a connection exists. */
export const initFlowConfigure = (): GcpConfigure => ({
	id: "",
	opens: 0,
	filter: { keep: null, runtimes: null },
	isFilterOpen: false,
	chooseFlags: { logs_enabled: true, metrics_enabled: false, security_enabled: false },
	asked: null,
	opened: null,
	isConfirmOpen: false,
	isSaving: false,
	isScriptExpanded: false,
	connectionStage: "choose",
	method: "script",
	rerun: null,
	sinkExisted: false,
	manualOpen: null,
	isManualTouched: false,
	isPromptShown: false,
	promptCopied: null,
	isConfirmingRemoval: false,
})

export const GcpCardModel = Schema.Struct({
	/** The band's 24h window, fixed when the card mounts. */
	window: TimeWindow,
	/** The workloads panel's service filter ("all" or a service id). */
	workloadFilter: Schema.String,
	/** The removal dialog's connection, while open. */
	disconnect: Schema.NullOr(GcpDisconnect),
	/** Kept in localStorage per org, and the entry whose dismissal is being confirmed. */
	removed: Schema.Array(RemovedConnector),
	dismissingId: Schema.NullOr(Schema.String),
	configure: Schema.NullOr(GcpConfigure),
	configureOpens: Schema.Number,
	/** A save in flight outlives a close, so a reopened wizard cannot send a second. */
	isWriting: Schema.Boolean,
	/** The card's clock once its poll has read one; null follows the page's. */
	clockMs: Schema.NullOr(Schema.Number),
	/** `/sources/new`: the new connection the flow creates (null on the integrations page). */
	draft: Schema.NullOr(GcpDraft),
})
export type GcpCardModel = typeof GcpCardModel.Type

export const initGcpConfigure = (
	connector: V2GcpConnector,
	opens: number,
	isSaving: boolean,
): GcpConfigure => ({
	id: connector.id,
	opens,
	filter: { keep: null, runtimes: null },
	isFilterOpen: false,
	chooseFlags: flagsOf(connector),
	asked: null,
	opened: null,
	isConfirmOpen: false,
	isSaving,
	isScriptExpanded: false,
	connectionStage: "choose",
	method: "script",
	rerun: null,
	sinkExisted: false,
	manualOpen: null,
	isManualTouched: false,
	isPromptShown: false,
	promptCopied: null,
	isConfirmingRemoval: false,
})

/** The wizard's connection as shown: what was just saved over the status's copy. */
export const shownConnector = (
	connectors: ReadonlyArray<V2GcpConnector>,
	configure: GcpConfigure,
): V2GcpConnector | undefined =>
	Option.match(
		Arr.findFirst(connectors, (entry) => entry.id === configure.id),
		{
			onNone: () => undefined,
			onSome: (saved) => (configure.asked === null ? saved : { ...saved, ...configure.asked }),
		},
	)

/** What the run step's script is asked for: `null` keeps an existing sink's filter. */
export const scriptsFilter = (connector: V2GcpConnector, configure: GcpConfigure) => {
	// Without the script the sink is the one found when the step opened.
	const sinkExists =
		configure.method === "script" ? connector.applied_logs_enabled === true : configure.sinkExisted
	return gcpLogFilterChoice(configure.filter, sinkExists).applicationLogs ?? null
}

/** A connection menu's picks. */
export const ConnectionAction = Schema.Literals(["configure", "logs", "infra", "disconnect"])
export type ConnectionAction = typeof ConnectionAction.Type

const ScopeField = Schema.Literals(["scopeId", "hostProjectId"])
export type ScopeField = typeof ScopeField.Type

export const GcpCardMessage = UiSchema.TaggedEnum({
	/** The status poll: 10 s while a connection settles or a dialog waits, else every minute. */
	TickedRefresh: { nowMs: Schema.Number },
	CompletedReadRemoved: { removed: Schema.Array(RemovedConnector) },
	ChangedWorkloadFilter: { value: Schema.String },
	PickedConnectionAction: { id: Schema.String, action: ConnectionAction },
	ClosedDisconnect: {},
	/** The source page's Delete asked for the focused connector's removal. */
	RequestedRemoval: {},
	ConfirmedDisconnect: {},
	/** `entry` is the cleanup reminder to keep, taken when the delete was sent (null: nothing to clean). */
	CompletedDisconnect: {
		entry: Schema.NullOr(RemovedConnector),
		cleanupScript: Schema.NullOr(Schema.String),
		error: Schema.NullOr(Schema.String),
	},
	ClickedScriptToggle: {},
	ClickedScriptRetry: {},
	ClickedDismissCleanup: { id: Schema.String },
	ClosedDismiss: {},
	ConfirmedDismiss: {},
	ClickedConfigure: { id: Schema.String, stage: Schema.Literals(["choose", "apply"]) },
	/** Cancel, Close, Done, the X and Escape: the wizard unmounts at once. */
	ClosedConfigure: {},
	ToggledCollect: { capability: Capability },
	/** A connection's switch: Edit data opens with that change drafted, to save from there. */
	ToggledFeature: { id: Schema.String, capability: Capability },
	ClickedLogFilter: {},
	ChangedFilterMode: { value: Schema.String },
	ClickedForwardOutput: {},
	ClickedUseOpenTelemetry: {},
	ToggledRuntime: { runtime: GcpLogRuntime },
	/** The data step's Continue, Save or "Save and continue". */
	ClickedChooseApply: {},
	ClosedConfirm: {},
	ConfirmedSave: {},
	CompletedUpdate: { opens: Schema.Number, flags: GcpFlags, error: Schema.NullOr(Schema.String) },
	/** "Edit" and Back. */
	ClickedRunEdit: {},
	ClickedScriptExpand: {},
	ClickedMethod: { method: SetupMethod },
	ClickedMethodContinue: {},
	ClickedManualStep: { title: Schema.String, firstTitle: Schema.NullOr(Schema.String) },
	ClickedCopyPrompt: { prompt: Schema.String },
	CompletedPromptCopy: { isCopied: Schema.Boolean },
	ClickedPromptBack: {},
	ClickedConfirmRemoval: {},
	CompletedConfirmRemoval: { error: Schema.NullOr(Schema.String) },
	ClickedRetry: {},
	/** `/sources/new`: the new connection's scope, its create, and where the flow stands. */
	PickedScopeType: { value: Schema.String },
	ChangedScopeField: { field: ScopeField, value: Schema.String },
	FocusedScopeField: { field: ScopeField },
	BlurredScopeField: { field: ScopeField },
	SubmittedCreate: {},
	CompletedCreate: { connector: Schema.NullOr(V2GcpConnector), failure: Schema.NullOr(LoadFailure) },
	ReportedFlow: { spec: FlowSpec },
})
export type GcpCardMessage = typeof GcpCardMessage.Type
