/** The session page's props, Model and messages. */
import { UiSchema } from "effect/ui"
import { AiSessionSpanCursor } from "@maple/domain/http"
import { Schema } from "effect"
import { AgentSessionSearch } from "../../../route/search"
import { nativePageProps } from "../../../context"
import { SpanScope } from "../../../queries/agent-session"
import { VirtualWindow } from "../model/kit/virtualize"
import { CopyState } from "@maple/views/traces/span-panel/model"
import * as Canvas from "@maple/views/service-map/xyflow/canvas"

export const ScrollRequest = Schema.Struct({
	seq: Schema.Number,
	index: Schema.Number,
	align: Schema.Literals(["auto", "center"]),
	reveal: Schema.Boolean,
})
export type ScrollRequest = typeof ScrollRequest.Type

/** The open view's lists: their windows, the waterfall's cursor, a scroll they should make, and
 *  whether the `?span=` landing was spent. Kept for `view`; another view starts fresh. */
export const ListsState = Schema.Struct({
	view: Schema.String,
	waterfallWindow: VirtualWindow,
	transcriptWindow: VirtualWindow,
	focusedSpanId: Schema.NullOr(Schema.String),
	scroll: Schema.NullOr(ScrollRequest),
	landed: Schema.Boolean,
})
export type ListsState = typeof ListsState.Type

export const SessionProps = nativePageProps({ sessionId: Schema.String, search: AgentSessionSearch })
export type SessionProps = typeof SessionProps.Type
export type Search = typeof AgentSessionSearch.Type

export const SESSION_VIEWS = ["overview", "trace", "flow", "transcript"] as const
export const SessionView = Schema.Literals(SESSION_VIEWS)
export type SessionView = typeof SessionView.Type

export const ViewOption = Schema.Literals([
	"agentSpansOnly",
	"collapseIdle",
	"mergeRepeats",
	"showThinking",
	"showPayloads",
])
export type ViewOption = typeof ViewOption.Type

export const CopyStatus = Schema.Literals(["idle", "copied", "error"])

export const SPAN_DETAIL_TABS = ["details", "messages", "tools", "logs"] as const
export const SpanDetailTab = Schema.Literals(SPAN_DETAIL_TABS)
export type SpanDetailTab = typeof SpanDetailTab.Type

/** The open span's copies and disclosures (the trace span panel's), and Try again's count on its detail read. */
export const SpanPanelState = Schema.Struct({
	spanId: Schema.NullOr(Schema.String),
	copies: Schema.Record(Schema.String, CopyState),
	openIds: Schema.Array(Schema.String),
	isErrorExpanded: Schema.Boolean,
	detailAttempt: Schema.Number,
})
export type SpanPanelState = typeof SpanPanelState.Type

export const freshSpanPanel = (spanId: string | null): SpanPanelState => ({
	spanId,
	copies: {},
	openIds: [],
	isErrorExpanded: false,
	detailAttempt: 0,
})

/** One background page asked for: its scope, the cursor it reads after, its size and Try again's count. */
export const MoreRequest = Schema.Struct({
	scope: SpanScope,
	after: AiSessionSpanCursor,
	limit: Schema.Number,
	attempt: Schema.Number,
})
export type MoreRequest = typeof MoreRequest.Type

/** The background drain of a session larger than one page, for the first page's read (`key`). */
export const MoreState = Schema.Struct({
	key: Schema.String,
	/** The first page's cursor: the agent pages start after it, and the app's pages too. */
	firstCursor: Schema.NullOr(AiSessionSpanCursor),
	requests: Schema.Array(MoreRequest),
	status: Schema.Literals(["loading", "complete", "failed"]),
})
export type MoreState = typeof MoreState.Type

export const SessionModel = Schema.Struct({
	/** The span filter: seeded from `?tool=`, the reader's from the first keystroke. */
	query: Schema.String,
	options: Schema.Struct({
		agentSpansOnly: Schema.Boolean,
		collapseIdle: Schema.Boolean,
		mergeRepeats: Schema.Boolean,
		showThinking: Schema.Boolean,
		showPayloads: Schema.Boolean,
	}),
	isDisplayOpen: Schema.Boolean,
	collapsedTurns: Schema.Array(Schema.String),
	openRows: Schema.Array(Schema.String),
	/** The Overview's Passed / Not checked disclosures, once the reader chose. */
	checksChoice: Schema.Struct({
		passed: Schema.NullOr(Schema.Boolean),
		skipped: Schema.NullOr(Schema.Boolean),
	}),
	/** The tool ledger row that is open. */
	ledgerOpen: Schema.NullOr(Schema.String),
	/** The span a cross-view jump landed on, highlighted until the next pick. */
	revealedSpanId: Schema.NullOr(Schema.String),
	/** The header's id copy and the hold's generation. */
	copy: Schema.Struct({ status: CopyStatus, generation: Schema.Number }),
	more: MoreState,
	/** Try again's count on the scores read. */
	scoresAttempt: Schema.Number,
	/** The URL the window was stamped into, once. */
	stamped: Schema.NullOr(Schema.String),
	lists: ListsState,
	/** Bodies measured as overrunning their clamp. */
	clampedBodies: Schema.Array(Schema.String),
	/** The payload copies share one status, for the payload last copied. */
	payloadCopy: Schema.Struct({
		key: Schema.NullOr(Schema.String),
		status: CopyStatus,
		generation: Schema.Number,
	}),
	/** The code block whose Copy shows its check (held 2s), and the hold's generation. */
	codeCopy: Schema.Struct({ code: Schema.NullOr(Schema.String), generation: Schema.Number }),
	/** The reader's span tab, held across spans and views; `null` picks by content. */
	spanTab: Schema.NullOr(SpanDetailTab),
	spanPanel: SpanPanelState,
	/** The Flow view's camera and pane, kept across view switches. */
	flowCanvas: Canvas.Model,
	/** The open flow was laid out again: its edges leave measured handles, a half pixel lower and one right. */
	isFlowRelaid: Schema.Boolean,
})
export type SessionModel = typeof SessionModel.Type

export const SessionMessage = UiSchema.TaggedEnum({
	/** The first page landed: the drain starts when the session did not fit it. */
	LandedFirstPage: { nextCursor: Schema.NullOr(AiSessionSpanCursor) },
	/** A background page landed, at its position in the drain. */
	LandedMorePage: {
		key: Schema.String,
		index: Schema.Number,
		nextCursor: Schema.NullOr(AiSessionSpanCursor),
	},
	/** A background page failed; `isTooLarge` asks again at half the page size. */
	FailedMorePage: { key: Schema.String, index: Schema.Number, isTooLarge: Schema.Boolean },
	/** The totals landed: the window can be stamped. */
	LandedTotals: {},
	/** The clock landed: a page that beat it can be stamped. */
	LandedClock: {},
	/** Try again on the failure card, before any page landed. */
	ClickedRetrySession: {},
	ClickedRetryLoad: {},
	ClickedRetryScores: {},
	PickedView: { view: Schema.String },
	PressedViewKey: { view: SessionView },
	ChangedDisplayOpen: { open: Schema.Boolean },
	ChangedQuery: { value: Schema.String },
	ClickedClearFilters: {},
	ToggledOption: { option: ViewOption },
	ToggledTurn: { turnId: Schema.String },
	ToggledRow: { key: Schema.String },
	ClickedSpan: { spanId: Schema.UndefinedOr(Schema.String) },
	ToggledChecks: { which: Schema.Literals(["passed", "skipped"]), isOpen: Schema.Boolean },
	ToggledLedgerTool: { name: Schema.String },
	ClickedOpenTools: {},
	ClickedCopyId: { text: Schema.String },
	CompletedCopyId: { isCopied: Schema.Boolean },
	ElapsedCopyHold: { generation: Schema.Number },
	ChangedWaterfallWindow: { window: VirtualWindow },
	ChangedTranscriptWindow: { window: VirtualWindow },
	/** A waterfall row: the cursor moves onto it and the span opens, or closes if it was open. */
	ClickedWaterfallSpan: { spanId: Schema.String },
	PressedSpanKey: { key: Schema.Literals(["Next", "Previous", "Open", "Escape"]) },
	/** The `?span=` landing was drawn: the cursor and scroll it asked for are now the view's own. */
	SpentLanding: { view: Schema.String, spanId: Schema.String, index: Schema.Number },
	/** A control that changes nothing (an arrow key on a segment switch, which keeps its tab stop). */
	Ignored: {},
	MeasuredClamp: { key: Schema.String, isClamped: Schema.Boolean },
	PressedBodyView: { key: Schema.String, isRaw: Schema.Boolean },
	ClickedPayloadCopy: { key: Schema.String, text: Schema.String },
	CompletedPayloadCopy: { key: Schema.String, generation: Schema.Number, isCopied: Schema.Boolean },
	ElapsedPayloadCopy: { key: Schema.String, generation: Schema.Number },
	ClickedCodeAction: {
		action: Schema.Literals(["copy", "download"]),
		code: Schema.String,
		language: Schema.String,
	},
	CompletedCodeAction: { code: Schema.String, isCopied: Schema.Boolean },
	ElapsedCodeCopied: { generation: Schema.Number },
	/** `null`: the pressed tab clicked again, which keeps it. */
	PickedSpanTab: { tab: Schema.NullOr(SpanDetailTab) },
	ClickedCloseSpan: {},
	/** The popover's "Open in Traces view": close it, cross, and land on the row. */
	ClickedOpenInTraceView: {},
	ClickedRetrySpanDetail: {},
	ClickedPanelCopy: { id: Schema.String, text: Schema.String },
	CompletedPanelCopy: { id: Schema.String, generation: Schema.Number, isCopied: Schema.Boolean },
	ElapsedPanelCopy: { id: Schema.String, generation: Schema.Number },
	ToggledPanelCollapsible: { id: Schema.String },
	ToggledPanelError: {},
	GotFlowCanvasMessage: { message: Canvas.Message },
	ClickedResetFlowView: {},
})
export type SessionMessage = typeof SessionMessage.Type
