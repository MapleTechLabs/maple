import { V2GcpConnector, V2GcpSetupScripts } from "@maple/domain/http/v2"
import { GcpLogRuntime, GcpScopeType } from "@maple/primitives"
import { Schema } from "effect"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as Dialog from "@maple/views/kit/dialog.helpers"
import * as Field from "@maple/views/kit/field.helpers"
import * as Select from "@maple/views/kit/select.helpers"
import * as ToggleGroup from "@maple/views/kit/toggle-group.helpers"
import { ConfigureTarget } from "./gcp-schema"

export const GcpFlags = Schema.Struct({
	logs_enabled: Schema.Boolean,
	metrics_enabled: Schema.Boolean,
	security_enabled: Schema.Boolean,
})

export type GcpFlags = typeof GcpFlags.Type

/** `GcpLogFilterDraft`: null is a choice not made. */
export const LogFilterDraft = Schema.Struct({
	keep: Schema.NullOr(Schema.Boolean),
	runtimes: Schema.NullOr(Schema.Array(GcpLogRuntime)),
})

export type LogFilterDraft = typeof LogFilterDraft.Type

/** When the run step was entered, and the report on record then. */
export const ApplyOpened = Schema.Struct({
	at: Schema.Number,
	rerun: Schema.Boolean,
	seen: Schema.NullOr(Schema.String),
})

export type ApplyOpened = typeof ApplyOpened.Type

/** How Google Cloud is set up, asked before every Set up step. */
export const SetupMethod = Schema.Literals(["script", "manual", "terraform", "alchemy"])

export type SetupMethod = typeof SetupMethod.Type

export const Capability = Schema.Literals(["logs", "metrics", "security"])

export type Capability = typeof Capability.Type

export const ConfigureModel = Schema.Struct({
	target: ConfigureTarget,
	dialog: Dialog.Model,
	/** Not saved: the script is asked for with it. Reopening starts over. */
	filter: LogFilterDraft,
	isFilterOpen: Schema.Boolean,
	filterMode: Select.Model,
	/** The connector this wizard created, until the status read lists it. */
	created: Schema.NullOr(V2GcpConnector),
	/** The connect flow's new connection: the scope fields and what to collect. */
	scopeType: GcpScopeType,
	scopeGroup: ToggleGroup.Model,
	scopeId: Field.Model,
	hostProjectId: Field.Model,
	newFlags: GcpFlags,
	createError: Schema.NullOr(Schema.String),
	isCreating: Schema.Boolean,
	chooseFlags: GcpFlags,
	asked: Schema.NullOr(GcpFlags),
	opened: Schema.NullOr(ApplyOpened),
	confirm: Dialog.Model,
	isSaving: Schema.Boolean,
	/** The run step's scripts, and its "Show all". */
	scripts: KeyedSchema(V2GcpSetupScripts, LoadFailure),
	isScriptExpanded: Schema.Boolean,
	/** The Method step or the data step, while `opened` is null. */
	connectionStage: Schema.Literals(["choose", "method"]),
	method: SetupMethod,
	/** Whether a run was asked for when the Method step was left; null before the data step. */
	rerun: Schema.NullOr(Schema.Boolean),
	/** Whether logs were confirmed when the Set up step opened. */
	sinkExisted: Schema.Boolean,
	/** The open console step; untouched, the first one is. */
	manualOpen: Schema.NullOr(Schema.String),
	isManualTouched: Schema.Boolean,
	/** The coding-agent prompt in the file's place, and whether its copy worked. */
	isPromptShown: Schema.Boolean,
	promptCopied: Schema.NullOr(Schema.Boolean),
	isConfirmingRemoval: Schema.Boolean,
})

export type ConfigureModel = typeof ConfigureModel.Type
