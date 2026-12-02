// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Tool page's and its error modal's props, Models and messages. */
import { UiSchema } from "@effect/ui"
import { AiToolErrorSampleCursor } from "@maple/domain/http"
import * as Chart from "@maple/views/charts/chart"
import { Schema } from "effect"
import { SortState } from "../../../../page/kit/table-sort"
import { FacetKey } from "../../../../page/kit/tools/toolbar"
import { AgentSessionToolSearch } from "../../../../route/search"
import { nativePageProps } from "../../../context"
import { TimeMessages } from "../Parts"
import { CopyState, ModalKey } from "./modal-data"

export const ToolProps = nativePageProps({ toolName: Schema.String, search: AgentSessionToolSearch })
export type ToolProps = typeof ToolProps.Type
export type Search = typeof AgentSessionToolSearch.Type

export const ToolMessage = UiSchema.TaggedEnum({
	...TimeMessages,
	ToggledFailingOnly: {},
	RemovedModelChip: {},
	ClickedErrorRow: { fingerprint: Schema.String },
	ClickedErrorsSort: { key: Schema.String },
	ToggledErrorsExpanded: {},
	PickedFacet: { facet: FacetKey, value: Schema.UndefinedOr(Schema.String) },
	GotChartMessage: { chartId: Schema.String, message: Chart.Message },
	// The error modal's own messages.
	ClickedLoadMore: {},
	ClickedSample: { index: Schema.Number },
	PressedModalKey: { key: ModalKey },
	ClickedStep: { offset: Schema.Literals([-1, 1]) },
	ClickedVariant: { variant: Schema.UndefinedOr(Schema.String) },
	ClickedSession: { session: Schema.UndefinedOr(Schema.String) },
	ClickedClose: {},
	ClickedCopyLink: {},
	CompletedCopyLink: { isCopied: Schema.Boolean },
	ClickedCopyArguments: { text: Schema.String },
	CompletedCopyArguments: { isCopied: Schema.Boolean },
	ToggledFullArguments: {},
	/** The URL named another group or narrowing: its samples start over from the first, open. */
	ReadNarrowing: { narrowing: Schema.String },
})
export type ToolMessage = typeof ToolMessage.Type

export const ToolModel = Schema.Struct({
	/** Reload's count: the window re-reads up to now on each. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	/** The Errors table's client-side sort and its "Show N more" fold. */
	errorsSort: SortState,
	isErrorsExpanded: Schema.Boolean,
	/** Each grid chart's crosshair and tooltip, by chart id. */
	charts: Schema.Record(Schema.String, Chart.Model),
	/** The error modal: the group and narrowing its samples were read for (`fingerprint|session|variant`). */
	narrowing: Schema.String,
	/** The cursors "Load more" asked for, after the first page. */
	cursors: Schema.Array(AiToolErrorSampleCursor),
	selected: Schema.Number,
	isSampleClosed: Schema.Boolean,
	linkCopy: CopyState,
	isFullArguments: Schema.Boolean,
	argumentsCopy: CopyState,
})
export type ToolModel = typeof ToolModel.Type
