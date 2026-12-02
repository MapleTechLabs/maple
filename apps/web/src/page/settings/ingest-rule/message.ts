import * as Policy from "@maple/domain/policy"
import { V2IngestRule, V2IngestRulePreview, V2IngestRuleStats } from "@maple/domain/http/v2"
import {
	IngestParseSource,
	IngestTimestampFormat,
	IngestRuleDetector,
	IngestRuleField,
	IngestRuleOp,
	IngestRuleRedactMethod,
	IngestRuleScope,
	IngestRuleSignal,
} from "@maple/domain/ingest-rules"
import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as Combobox from "@maple/views/ui/combobox"
import { ActionType, StepKind, StepText, TextPart } from "../../../native/pages/settings/ingest-rule/form"
import { ImpactWindow } from "../../../native/pages/settings/ingest-rule/impact"
import { PreviewSignal, Samples } from "../../../native/pages/settings/ingest-rule/preview"

const outcome = <S extends Schema.Top>(success: S) => Schema.Result(success, LoadFailure)

export const KeyScope = Schema.Literals(["span", "log", "resource"])
export type KeyScope = typeof KeyScope.Type

export const Message = defineMessageUnion({
	CompletedFetchExisting: { result: outcome(V2IngestRule) },
	CompletedFetchSession: { orgId: Schema.String, grants: Schema.Array(Policy.PermissionName) },
	CompletedFetchKeys: { scope: KeyScope, keys: Schema.Array(Schema.String) },
	CompletedFetchServices: { services: Schema.Array(Schema.String) },
	CompletedFetchSamples: { key: Schema.String, result: outcome(Samples) },
	ChangedText: { part: TextPart, value: Schema.String },
	ToggledEnabled: {},
	ToggledSignal: { signal: IngestRuleSignal },
	PickedAction: { actionType: ActionType },
	AddedCondition: {},
	RemovedCondition: { id: Schema.Number },
	ChangedConditionField: { id: Schema.Number, field: IngestRuleField },
	ChangedConditionOp: { id: Schema.Number, op: IngestRuleOp },
	ChangedConditionValue: { id: Schema.Number, value: Schema.String },
	ChangedConditionValues: { id: Schema.Number, values: Schema.String },
	ToggledConditionValue: { id: Schema.Number, value: Schema.String },
	GotKeyMessage: { id: Schema.Number, message: Combobox.Message },
	ToggledDetector: { detector: IngestRuleDetector },
	ToggledScope: { scope: IngestRuleScope },
	PickedMethod: { method: IngestRuleRedactMethod },
	AddedStep: { kind: StepKind },
	RemovedStep: { id: Schema.Number },
	MovedStep: { id: Schema.Number, by: Schema.Literals([-1, 1]) },
	ChangedStepKind: { id: Schema.Number, kind: StepKind },
	ChangedStepSource: { id: Schema.Number, source: IngestParseSource },
	ChangedStepText: { id: Schema.Number, part: StepText, value: Schema.String },
	ChangedStepFormat: { id: Schema.Number, format: IngestTimestampFormat },
	PickedPreviewSignal: { signal: PreviewSignal },
	PickedPreviewService: { service: Schema.String },
	ClickedRetryPreview: {},
	CompletedFetchImpact: { seq: Schema.Number, result: outcome(V2IngestRuleStats) },
	PickedImpactWindow: { window: ImpactWindow },
	ElapsedEstimateDebounce: { seq: Schema.Number },
	CompletedFetchEstimate: { key: Schema.String, result: outcome(V2IngestRulePreview) },
	ClickedRetryEstimate: {},
	ClickedRetryImpact: {},
	ClickedSave: {},
	CompletedSave: { result: outcome(V2IngestRule) },
})
export type Message = typeof Message.Type
