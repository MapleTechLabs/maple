/** The Agent feedback tab: what agents reported about Maple, for the Maple team to work through. */
import { Command, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { AgentFeedbackStatus } from "@maple/domain/http"
import { encodePublicId, PublicIdPrefixes } from "@maple/domain/http/v2"
import { AgentFeedbackId } from "@maple/primitives"
import { writeClipboard } from "@maple/ui/lib/clipboard"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { SEARCH_DEBOUNCE } from "@maple/views/data/timing.helpers"
import { Array as Arr, Effect, Number as Num, Schema, Stream } from "effect"
import { Navigate, toast } from "../../../app-requests"
import { copiedTitle, copyFailedTitle } from "../../../kit/clipboard"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import { AgentFeedbackTag, ListAgentFeedback } from "../../../queries/settings-agent-feedback"
import { AppRoute, hrefOf } from "../../../route"
import type { SettingsSearch } from "../../../route/search"
import {
	AGENT_FEEDBACK_TAB_ENTRY,
	AgentFeedbackTabMessage as Msg,
	AgentFeedbackTabMessage,
	AgentFeedbackTabModel,
	AgentFeedbackTabProps,
	ALL,
	canLoadMore,
	filtersOf,
	listOf,
	reportOf,
	searchTextOf,
} from "./model"
import { agentFeedbackTabView } from "./view"

/** Reload, or Retry of a failed first page: the list reads again from its newest report. */
export class RefreshAgentFeedback extends Command.Service<RefreshAgentFeedback>()("agentFeedback/Refresh", {
	invalidates: () => [AgentFeedbackTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class SetAgentFeedbackStatus extends Command.Service<SetAgentFeedbackStatus>()(
	"agentFeedback/SetStatus",
	{
		args: { id: AgentFeedbackId, status: AgentFeedbackStatus },
		error: LoadFailure,
		invalidates: () => [AgentFeedbackTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ id, status }) =>
					client.agentFeedbackTriage
						.update({ params: { id }, payload: { status } })
						.pipe(Effect.asVoid, Effect.mapError(toLoadFailure)),
		),
	)
}

/** The search box's debounce; a newer keystroke bumps the generation. */
export const DebounceFeedbackSearch = Command.make(
	"agentFeedback/DebounceSearch",
	{ args: { generation: Schema.Number } },
	({ generation }) => Effect.as(Effect.sleep(SEARCH_DEBOUNCE), Msg.ElapsedSearchDebounce({ generation })),
)

export const CopyFeedbackId = Command.make(
	"agentFeedback/CopyId",
	{ args: { label: Schema.String, value: Schema.String } },
	({ label, value }) => Effect.map(writeClipboard(value), (isOk) => Msg.CompletedCopy({ label, isOk })),
)

export const AgentFeedbackTabDef = Html.component({
	name: "AgentFeedbackTab",
	props: AgentFeedbackTabProps,
	model: AgentFeedbackTabModel,
	message: AgentFeedbackTabMessage,
	queries: {
		reports: {
			query: ListAgentFeedback,
			// The tab stays mounted behind the others: reading there would also audit a read nobody made.
			args: ({ props }) =>
				props.search.tab === "agent-feedback"
					? { orgId: props.orgId, filters: filtersOf(props.search) }
					: undefined,
		},
	},
})

type Impl = Parameters<typeof AgentFeedbackTabDef.make>[0]
type Update = Extract<Impl["update"], { readonly ClickedRetry: unknown }>
type Step = Parameters<Update["ClickedRetry"]>[0]

/** The URL with `patch` over its search; a filter's default value leaves it. */
const navigate = ($: Step, patch: Partial<typeof SettingsSearch.Type>) =>
	Navigate.make({
		url: hrefOf(AppRoute.Settings({ search: { ...$.props.search, ...patch } })),
		isReplace: true,
	})

/** The button spins until the list shows the change, but not forever. */
const REFETCH_BUDGET = "10 seconds"

const orAll = (value: string) => (value === ALL ? undefined : value)

const toggled = (values: ReadonlyArray<string>, value: string) =>
	values.includes(value) ? Arr.filter(values, (entry) => entry !== value) : [...values, value]

const doneSaving = ($: Step, id: AgentFeedbackId) =>
	$.evolve({ saving: Arr.filter($.model.saving, (saving) => saving !== id) })

const update: Update = {
	// A failed Load more asks for that page again; a failed first page reads the list again.
	ClickedRetry: ($) =>
		listOf($.queries.reports)?.more._tag === "Failed" && canLoadMore($.queries.reports)
			? $.loadMore("reports")
			: $.run(RefreshAgentFeedback.make({})),
	ClickedLoadMore: ($) => (canLoadMore($.queries.reports) ? $.loadMore("reports") : $.model),
	ToggledReport: ($, { id }) => $.evolve({ expanded: toggled($.model.expanded, id) }),
	SelectedView: ($, { value }) => $.run(navigate($, { status: value === "open" ? undefined : value })),
	PickedKind: ($, { value }) => $.run(navigate($, { kind: orAll(value) })),
	PickedImpact: ($, { value }) => $.run(navigate($, { impact: orAll(value) })),
	ChangedSearchDraft: ($, { value }) => {
		const searchGeneration = Num.increment($.model.searchGeneration)
		return $.evolve({ searchDraft: value, searchGeneration }).run(
			DebounceFeedbackSearch.make({ generation: searchGeneration }),
		)
	},
	ElapsedSearchDebounce: ($, { generation }) => {
		const text = searchTextOf($.model.searchDraft)
		if (generation !== $.model.searchGeneration || text === $.model.sentSearch) return $.model
		// The tab stays mounted behind the others, and the URL is theirs then.
		if ($.props.search.tab !== "agent-feedback") return $.evolve({ searchDraft: $.model.sentSearch })
		return $.evolve({ sentSearch: text }).run(navigate($, { q: text === "" ? undefined : text }))
	},
	ReadUrlSearch: ($, { q }) =>
		q === $.model.sentSearch ? $.model : $.evolve({ searchDraft: q, sentSearch: q }),
	RemovedOrganization: ($) => $.run(navigate($, { organization: undefined })),
	ClickedClearFilters: ($) =>
		$.evolve({
			searchDraft: "",
			sentSearch: "",
			searchGeneration: Num.increment($.model.searchGeneration),
		}).run(navigate($, { kind: undefined, impact: undefined, q: undefined, organization: undefined })),
	ClickedStatus: ($, { id, status }) =>
		$.model.saving.includes(id)
			? $.model
			: $.evolve({ saving: [...$.model.saving, id] }).run(
					SetAgentFeedbackStatus.make({ id, status }).pipe(
						Command.match({
							onSuccess: () => Msg.SucceededStatus({ id }),
							onFailure: () => Msg.FailedStatus({ id }),
						}),
						Command.afterRefetch(REFETCH_BUDGET),
					),
				),
	SucceededStatus: ($, { id }) => doneSaving($, id),
	// A lost response can follow a saved change, so the list says what is stored.
	FailedStatus: ($, { id }) =>
		doneSaving($, id).run(
			toast("error", "Couldn't update the report", "Try again."),
			RefreshAgentFeedback.make({}),
		),
	PickedAction: ($, { id, action }) => {
		const report = reportOf($.queries.reports, id)
		if (report === undefined) return $.model
		switch (action) {
			case "filter-organization":
				return $.run(navigate($, { organization: report.organization.id }))
			case "copy-report":
				return $.run(
					CopyFeedbackId.make({
						label: "Report ID",
						value: encodePublicId(PublicIdPrefixes.agentFeedback, id),
					}),
				)
			case "copy-organization":
				return $.run(CopyFeedbackId.make({ label: "Organization ID", value: report.organization.id }))
			case "copy-user":
				return $.run(CopyFeedbackId.make({ label: "User ID", value: report.userId }))
		}
	},
	CompletedCopy: ($, { label, isOk }) =>
		$.run(isOk ? toast("success", copiedTitle(label)) : toast("error", copyFailedTitle(label))),
}

const subscriptions: Impl["subscriptions"] = ($) => [
	Subscription.make("feedback-search", $.props.search.q ?? "", (q) =>
		Stream.make(Msg.ReadUrlSearch({ q })),
	),
]

const view: Impl["view"] = (h, model) =>
	agentFeedbackTabView(h, { model, props: h.props, reports: h.queries.reports })

/** The tab entered with `seed` over its entry Model, as if those messages had already arrived. */
export const seededAgentFeedbackTab = (seed: Partial<AgentFeedbackTabModel>) =>
	AgentFeedbackTabDef.make({
		init: () => ({ ...AGENT_FEEDBACK_TAB_ENTRY, ...seed }),
		update,
		subscriptions,
		view,
	})

export const AgentFeedbackTab = seededAgentFeedbackTab({})

/** The tab's reads and writes, for the page that mounts it to provide (with the app requests). */
export const agentFeedbackTabLayers = [
	ListAgentFeedback.layer,
	RefreshAgentFeedback.layer,
	SetAgentFeedbackStatus.layer,
] as const
