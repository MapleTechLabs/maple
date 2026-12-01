import { ComplianceFrameworkId } from "@maple/domain/compliance"
import { ComplianceControlsResponse, ComplianceSummaryResponse } from "@maple/domain/http"
import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import { SecurityComplianceSearch } from "../../../route/search"

// `/security/compliance`: one framework's controls read against the org's findings and setup.
// Readiness, not an audit. The URL holds the framework; the export saves the same rows as CSV.

export type Search = SecurityComplianceSearch

export const Summary = ComplianceSummaryResponse
export type Summary = typeof Summary.Type

export const Controls = ComplianceControlsResponse
export type Controls = typeof Controls.Type

export const ExportState = Schema.Literals(["idle", "exporting", "failed"])
export type ExportState = typeof ExportState.Type

export const Model = Schema.Struct({
	framework: ComplianceFrameworkId,
	summary: KeyedSchema(Summary, LoadFailure),
	controls: KeyedSchema(Controls, LoadFailure),
	exportState: ExportState,
})
export type Model = typeof Model.Type

export const Message = defineMessageUnion({
	CompletedFetchSummary: { key: Schema.String, result: Schema.Result(Summary, LoadFailure) },
	CompletedFetchControls: { key: Schema.String, result: Schema.Result(Controls, LoadFailure) },
	ClickedRetry: {},
	ClickedExport: {},
	CompletedExport: { isSaved: Schema.Boolean },
})
export type Message = typeof Message.Type
