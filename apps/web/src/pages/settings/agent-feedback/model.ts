/** The Agent feedback tab's props, Model and messages, and the filters it derives from the `/settings` search. */
import { UiSchema } from "effect/ui"
import {
	AgentFeedbackImpact,
	AgentFeedbackKind,
	type AgentFeedbackReport,
	AgentFeedbackStatus,
} from "@maple/domain/http"
import { AgentFeedbackId, OrgId } from "@maple/primitives"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { AgentFeedbackFilters } from "../../../queries/settings-agent-feedback"
import { SettingsSearch } from "../../../route/search"

type Search = typeof SettingsSearch.Type

/** The "no filter" value of the kind and impact selects. */
export const ALL = "all"

/** The search's own limit on the API. */
const SEARCH_MAX = 200

/** The view tabs. The list opens on what still needs a look, so `open` is what an absent `status` means. */
export const FEEDBACK_VIEWS = ["open", "done", "all"] as const
export type FeedbackView = (typeof FEEDBACK_VIEWS)[number]

export const AgentFeedbackTabProps = Schema.Struct({
	orgId: Schema.String,
	/** The `/settings` search: the filters live there, and a change goes back as a navigation. */
	search: SettingsSearch,
	nowMs: Schema.Number,
	timeZone: Schema.String,
})
export type AgentFeedbackTabProps = typeof AgentFeedbackTabProps.Type

export const AgentFeedbackTabModel = Schema.Struct({
	expanded: Schema.Array(Schema.String),
	/** The reports whose status is being written. */
	saving: Schema.Array(AgentFeedbackId),
	/** The search box's input and its debounce generation. */
	searchDraft: Schema.String,
	searchGeneration: Schema.Number,
	/** The search last put in the URL, so its own echo never overwrites what is typed since. */
	sentSearch: Schema.String,
})
export type AgentFeedbackTabModel = typeof AgentFeedbackTabModel.Type

export const AGENT_FEEDBACK_TAB_ENTRY: AgentFeedbackTabModel = {
	expanded: [],
	saving: [],
	searchDraft: "",
	searchGeneration: 0,
	sentSearch: "",
}

const picked = { value: Schema.String }

/** What a report's menu offers. */
export const ReportAction = Schema.Literals([
	"filter-organization",
	"copy-report",
	"copy-organization",
	"copy-user",
])
export type ReportAction = typeof ReportAction.Type

export const AgentFeedbackTabMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedLoadMore: {},
	ToggledReport: { id: Schema.String },
	SelectedView: picked,
	PickedKind: picked,
	PickedImpact: picked,
	ChangedSearchDraft: picked,
	ElapsedSearchDebounce: { generation: Schema.Number },
	/** The URL's search changed: the box follows a change it did not send. */
	ReadUrlSearch: { q: Schema.String },
	RemovedOrganization: {},
	ClickedClearFilters: {},
	ClickedStatus: { id: AgentFeedbackId, status: AgentFeedbackStatus },
	SucceededStatus: { id: AgentFeedbackId },
	FailedStatus: { id: AgentFeedbackId },
	PickedAction: { id: AgentFeedbackId, action: ReportAction },
	CompletedCopy: { label: Schema.String, isOk: Schema.Boolean },
})
export type AgentFeedbackTabMessage = typeof AgentFeedbackTabMessage.Type

const asView = Schema.decodeUnknownOption(Schema.Literals(FEEDBACK_VIEWS))
const asKind = Schema.decodeUnknownOption(AgentFeedbackKind)
const asImpact = Schema.decodeUnknownOption(AgentFeedbackImpact)
const asOrganization = Schema.decodeUnknownOption(OrgId)

export const viewOf = (search: Search): FeedbackView => Option.getOrElse(asView(search.status), () => "open")

export const searchTextOf = (draft: string): string => Str.trim(Str.slice(0, SEARCH_MAX)(Str.trim(draft)))

const asSearchText = (q: string | undefined) => Option.liftPredicate(searchTextOf(q ?? ""), Str.isNonEmpty)

/** The list's filters from the URL; a value it does not know is no filter. */
export const filtersOf = (search: Search): AgentFeedbackFilters => {
	const view = viewOf(search)
	return {
		...(view !== "all" && { status: view }),
		...Option.match(asKind(search.kind), { onNone: () => undefined, onSome: (kind) => ({ kind }) }),
		...Option.match(asImpact(search.impact), {
			onNone: () => undefined,
			onSome: (impact) => ({ impact }),
		}),
		...Option.match(asSearchText(search.q), {
			onNone: () => undefined,
			onSome: (text) => ({ search: text }),
		}),
		...Option.match(asOrganization(search.organization), {
			onNone: () => undefined,
			onSome: (organizationId) => ({ organizationId }),
		}),
	}
}

/** Any filter besides the view tabs. */
export const isFiltered = ({ kind, impact, search, organizationId }: AgentFeedbackFilters): boolean =>
	(kind ?? impact ?? search ?? organizationId) !== undefined

type Reports = AsyncResult.AsyncResult<
	Readonly<{
		items: ReadonlyArray<AgentFeedbackReport>
		more: Readonly<
			| { _tag: "Available" }
			| { _tag: "Loading" }
			| { _tag: "End" }
			| { _tag: "Failed"; error: LoadFailure }
		>
	}>,
	LoadFailure
>

/** The list as it stands: its reports (kept through a refetch) and what a Load more would do. */
export const listOf = (reports: Reports) => Option.getOrNull(AsyncResult.value(reports))

/** The list is being read again, or a page is being added to it. */
export const isWaitingOf = (reports: Reports): boolean =>
	reports.waiting || listOf(reports)?.more._tag === "Loading"

export const canLoadMore = (reports: Reports): boolean => {
	const more = listOf(reports)?.more._tag
	return !reports.waiting && (more === "Available" || more === "Failed")
}

export const reportOf = (reports: Reports, id: string): AgentFeedbackReport | undefined =>
	Option.getOrUndefined(Arr.findFirst(listOf(reports)?.items ?? [], (report) => report.id === id))

export type FeedbackCtx = Readonly<{
	model: AgentFeedbackTabModel
	props: AgentFeedbackTabProps
	reports: Reports
}>
