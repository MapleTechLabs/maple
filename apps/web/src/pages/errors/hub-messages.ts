/** The errors hub's messages, and the Commands that answer with them. */
import {
	ErrorIssueId,
	EscalationPolicyEvaluationRequest,
	IssueSeverity,
	WorkflowState,
} from "@maple/domain/http"
import { writeClipboard } from "@maple/ui/lib/clipboard"
import { Command, UiSchema } from "effect/ui"
import { RELOAD_SPIN, SEARCH_DEBOUNCE } from "@maple/views/data/timing.helpers"
import { ContextMenuEvents } from "@maple/views/kit/ContextMenu"
import { FilterSectionsMessage } from "@maple/views/kit/filters/FilterSections"
import { Effect, Schema } from "effect"
import { MapleInternalApiClient } from "../../platform/api-clients"
import { ErrorIssueInvestigationsTag } from "../../queries/error-issue"
import { ErrorIssuesTag, ListErrorIssuesPage } from "../../queries/errors"
import { HubWrite, runHubWrite, WriteOutcome } from "./hub-writes"

export const FilterParam = Schema.Literals(["service", "env", "kind", "regressed"])
export const PickerKind = Schema.Literals(["severity", "state"])
export type PickerKind = typeof PickerKind.Type

export const HubMessage = UiSchema.TaggedEnum({
	/** The URL's search now: a new one resyncs the search box and starts the list over. */
	ReadRoute: { href: Schema.String, q: Schema.String },
	MountedFilterRail: {},
	/** The volume ranking answered for the filters on screen. */
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedRetry: {},
	ClickedLoadMore: { cursor: Schema.String },
	ClickedRetryPage: {},
	ToggledFilterOption: { param: FilterParam, name: Schema.String },
	ClickedClearFilters: {},
	RemovedFilterChip: { param: FilterParam },
	ChangedSearchDraft: { value: Schema.String },
	ElapsedSearchDebounce: { generation: Schema.Number },
	SelectedView: { value: Schema.String },
	PickedSort: { value: Schema.String },
	PickedSeverity: { value: Schema.String },
	ClickedViewAll: {},
	ClickedClearSearch: {},
	ClickedShowAllSeverities: {},
	ToggledRow: { id: Schema.String },
	/** A row checkbox clicked with Shift held extends from the anchor. */
	ClickedRowSelect: { id: Schema.String, isShift: Schema.Boolean },
	PressedListKey: { key: Schema.String, isShift: Schema.Boolean },
	ToggledAllRows: {},
	ClickedInvestigation: { id: Schema.String },
	ClickedPickerTrigger: { id: Schema.String, kind: PickerKind },
	PickedPickerValue: { value: Schema.String },
	ClosedPicker: {},
	GotRowMenuEvent: { id: Schema.String, event: ContextMenuEvents },
	ClickedBulkClaim: {},
	ClickedClearSelection: {},
	PickedBulkSeverity: { value: Schema.String },
	PickedBulkState: { value: Schema.String },
	PickedBulkMergeTarget: { value: Schema.String },
	CompletedHubWrite: {
		ids: Schema.Array(Schema.String),
		write: HubWrite,
		isBulk: Schema.Boolean,
		outcome: WriteOutcome,
	},
	CompletedCopy: { label: Schema.String, isOk: Schema.Boolean },
	/** Who a severity change notifies; `null` when that could not be read. */
	EvaluatedEscalation: {
		severity: IssueSeverity,
		ids: Schema.Array(Schema.String),
		isBulk: Schema.Boolean,
		preview: Schema.NullOr(
			Schema.Struct({
				outcome: Schema.Literals(["route", "skip"]),
				destinationIds: Schema.Array(Schema.String),
			}),
		),
	},
	ClosedSeverityConfirm: {},
	ClickedConfirmSeverity: {},
	CompletedOpenInNewTab: {},
	GotFilterSectionsMessage: { message: FilterSectionsMessage },
	/** The sections' open states remembered from other pages, read on entry. */
	ReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	/** The filter rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type HubMessage = typeof HubMessage.Type

/** The search box's debounce; a newer keystroke bumps the generation. */
export const DebounceErrorsSearch = Command.make(
	"errors/DebounceSearch",
	{ args: { generation: Schema.Number } },
	({ generation }) =>
		Effect.as(Effect.sleep(SEARCH_DEBOUNCE), HubMessage.ElapsedSearchDebounce({ generation })),
)

/** How long Reload shows its spinner. */
export const CompleteErrorsReloadSpin = Command.make(
	"errors/CompleteReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) => Effect.as(Effect.sleep(RELOAD_SPIN), HubMessage.CompletedReloadSpin({ version })),
)

/** A write that took (or a conflict that says the rows are stale): every issue read again. */
export class RefreshErrorIssues extends Command.Service<RefreshErrorIssues>()("errors/RefreshIssues", {
	invalidates: () => [ErrorIssuesTag, ErrorIssueInvestigationsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Asks who a severity change notifies, before it is written. */
export class EvaluateHubEscalation extends Command.Service<EvaluateHubEscalation>()(
	"errors/EvaluateEscalation",
	{
		args: { severity: IssueSeverity, ids: Schema.Array(Schema.String), isBulk: Schema.Boolean },
		success: HubMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => (picked) =>
				Effect.match(
					client.errors.evaluateEscalationPolicy({
						payload: new EscalationPolicyEvaluationRequest({
							severity: picked.severity,
							source: "manual",
						}),
					}),
					{
						onSuccess: (preview) => HubMessage.EvaluatedEscalation({ ...picked, preview }),
						onFailure: () => HubMessage.EvaluatedEscalation({ ...picked, preview: null }),
					},
				),
		),
	)
}

/** One row's write, or the bulk bar's over the selection; each issue's outcome kept. */
export class RunHubWrite extends Command.Service<RunHubWrite>()("errors/RunHubWrite", {
	args: {
		ids: Schema.Array(ErrorIssueId),
		write: HubWrite,
		isBulk: Schema.Boolean,
		/** The state each row showed when picked, so a move another tab beat is refused (409). */
		expectedStates: Schema.Record(Schema.String, WorkflowState),
	},
	success: HubMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ ids, write, isBulk, expectedStates }) =>
					runHubWrite(client, ids, write, expectedStates, (outcome) =>
						HubMessage.CompletedHubWrite({ ids, write, isBulk, outcome }),
					),
		),
	)
}

/** `isPath` copies an absolute link on this origin. */
export const CopyRowText = Command.make(
	"errors/CopyRowText",
	{ args: { label: Schema.String, text: Schema.String, isPath: Schema.Boolean } },
	({ label, text, isPath }) =>
		// Suspended: the origin is read when the copy runs, not when the Command is made.
		Effect.suspend(() =>
			Effect.map(writeClipboard(isPath ? `${window.location.origin}${text}` : text), (isOk) =>
				HubMessage.CompletedCopy({ label, isOk }),
			),
		),
)

export const OpenInNewTab = Command.make(
	"errors/OpenInNewTab",
	{ args: { path: Schema.String } },
	({ path }) =>
		Effect.sync(() => {
			window.open(path, "_blank", "noopener,noreferrer")
			return HubMessage.CompletedOpenInNewTab()
		}),
)

/** Try again on a failed page: that page is read again. */
export class RetryErrorsPage extends Command.Service<RetryErrorsPage>()("errors/RetryPage", {
	args: ListErrorIssuesPage.args,
	invalidates: (args) => [ListErrorIssuesPage.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
