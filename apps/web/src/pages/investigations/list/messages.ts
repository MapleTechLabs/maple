/** The investigations list's messages, and the Commands that answer with them. */
import { Command, UiSchema } from "effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { SEARCH_DEBOUNCE } from "@maple/views/data/timing.helpers"
import { Clock, Effect, Schema } from "effect"
import { MapleApiV2Client } from "../../../platform/api-clients"
import { InvestigationsTag, ListInvestigationsPage } from "../../../queries/investigations"

export const ListMessage = UiSchema.TaggedEnum({
	TickedPoll: {},
	ReadClock: { nowMs: Schema.Number },
	/** The URL's search now: a new one resyncs the search box and drops the row focus. */
	ReadRoute: { href: Schema.String, q: Schema.String },
	/** Reads a failed page again: the first, or the one after `cursor`. */
	ClickedRetry: { cursor: Schema.NullOr(Schema.String) },
	ClickedLoadMore: { cursor: Schema.String },
	ChangedSubject: { value: Schema.String },
	SubmittedSubject: {},
	ClickedSuggestion: { title: Schema.String },
	SucceededCreate: { id: Schema.String },
	FailedCreate: { failure: LoadFailure },
	ChangedSearchDraft: { value: Schema.String },
	ElapsedSearchDebounce: { generation: Schema.Number },
	ClickedClearFilters: {},
	/** A list key from the page: J / K / arrows, Enter, Escape. */
	PressedListKey: { key: Schema.String },
	CompletedScrollFocusedRow: {},
	/** A click on a row outside its links. */
	ClickedRow: { id: Schema.String },
	SelectedView: { value: Schema.String },
	PickedKind: { value: Schema.String },
	PickedSort: { value: Schema.String },
})
export type ListMessage = typeof ListMessage.Type

/** The clock, read once on entry for the relative times and the triage strip's 24 hours. */
export const ReadListClock = Command.make("investigations/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => ListMessage.ReadClock({ nowMs })),
)

/** The search box's debounce; a newer keystroke bumps the generation. */
export const DebounceInvestigationsSearch = Command.make(
	"investigations/DebounceSearch",
	{ args: { generation: Schema.Number } },
	({ generation }) =>
		Effect.as(Effect.sleep(SEARCH_DEBOUNCE), ListMessage.ElapsedSearchDebounce({ generation })),
)

/** Try again on a failed first page: that page is read again. */
export class RetryInvestigationsPage extends Command.Service<RetryInvestigationsPage>()(
	"investigations/RetryPage",
	{
		args: ListInvestigationsPage.args,
		invalidates: (args) => [ListInvestigationsPage.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The loaded pages are read again while one of their runs is still going. */
export class RefreshInvestigationsList extends Command.Service<RefreshInvestigationsList>()(
	"investigations/RefreshList",
	{ invalidates: () => [InvestigationsTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** `investigations.create` with a freeform subject: the investigate bar and the hero. */
export class CreateQuestion extends Command.Service<CreateQuestion>()("investigations/CreateQuestion", {
	args: { title: Schema.String },
	success: ListMessage,
	// The new run heads the list when the page is next shown.
	invalidates: () => [InvestigationsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ title }) =>
				client.investigations
					.create({
						payload: {
							subject: { type: "freeform", title, prompt: title, context_refs: [] },
							snapshot: {
								title,
								scope: null,
								status: "open",
								severity: null,
								facts: [],
								references: [],
								incidentStartedAt: null,
								incidentEndedAt: null,
							},
						},
					})
					.pipe(
						Effect.match({
							onSuccess: (created) => ListMessage.SucceededCreate({ id: String(created.id) }),
							onFailure: (error) => ListMessage.FailedCreate({ failure: toLoadFailure(error) }),
						}),
					)
		}),
	)
}
