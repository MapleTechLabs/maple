// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The rule page's Model: what the viewer did on it; every fetched row lives in its queries. */
import { AlertCheckDocument } from "@maple/domain/http"
import * as Chart from "@maple/views/charts/chart"
import { Schema } from "effect"
import { CheckStatusFilter, SignalSource, StateFilter } from "./messages"

export const RuleModel = Schema.Struct({
	/** The wall clock the diagnosis labels read; 0 until read on entry. */
	nowMs: Schema.Number,
	stateFilter: StateFilter,
	checkStatusFilter: CheckStatusFilter,
	signalSource: SignalSource,
	selectedBucket: Schema.NullOr(
		Schema.Struct({ index: Schema.Number, start: Schema.Number, end: Schema.Number }),
	),
	/** The selected rail bucket's own checks, and the request that may still write them. */
	bucketChecks: Schema.Array(AlertCheckDocument),
	isBucketLoading: Schema.Boolean,
	bucketRequest: Schema.Number,
	isShowingAllIncidents: Schema.Boolean,
	/** The checks panel's "Load 100 more" pages, and the cursor they left (`null`: no more). */
	extraChecks: Schema.Array(AlertCheckDocument),
	cursorOverride: Schema.NullOr(Schema.Struct({ cursor: Schema.NullOr(Schema.String) })),
	isLoadingMoreChecks: Schema.Boolean,
	/** Bumped when the panel starts over (window or filter): a load-more for an older one is dropped. */
	checksGeneration: Schema.Number,
	/** The diagnosis panel: its header toggle (`null` follows the verdict), steps and evidence. */
	isDiagnosisExpanded: Schema.NullOr(Schema.Boolean),
	isShowingAllStages: Schema.Boolean,
	selectedGroup: Schema.NullOr(Schema.String),
	stageOpen: Schema.Record(Schema.String, Schema.Boolean),
	stageEvidenceExpanded: Schema.Array(Schema.String),
	isTogglingRule: Schema.Boolean,
	isOpeningInvestigation: Schema.Boolean,
	/** Reload's count: the window re-reads up to now on each. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	chart: Chart.Model,
	silenceOpen: Schema.Boolean,
	/** Counts the openings: each one is a fresh form. */
	silenceOpening: Schema.Number,
})
export type RuleModel = typeof RuleModel.Type

export const ENTRY_MODEL: RuleModel = {
	nowMs: 0,
	stateFilter: "all",
	checkStatusFilter: "all",
	signalSource: "preview",
	selectedBucket: null,
	bucketChecks: [],
	isBucketLoading: false,
	bucketRequest: 0,
	isShowingAllIncidents: false,
	extraChecks: [],
	cursorOverride: null,
	isLoadingMoreChecks: false,
	checksGeneration: 0,
	isDiagnosisExpanded: null,
	isShowingAllStages: false,
	selectedGroup: null,
	stageOpen: {},
	stageEvidenceExpanded: [],
	isTogglingRule: false,
	isOpeningInvestigation: false,
	refreshVersion: 0,
	isReloading: false,
	chart: Chart.init(),
	silenceOpen: false,
	silenceOpening: 0,
}
