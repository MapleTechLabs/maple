import { SecurityFindingsListResponse } from "@maple/domain/http"
import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import { laterPagesFields } from "@maple/views/data/infinite-pages"
import { SecurityAllFindingsSearch } from "../../../route/search"

// `/security/findings`: every Security source's findings on one list, worst first, under the URL's
// filters. Each row links to its source's own page.

export type Search = SecurityAllFindingsSearch

export const FindingsPage = SecurityFindingsListResponse
export type FindingsPage = typeof FindingsPage.Type

export const LaterPages = Schema.Struct({
	key: Schema.NullOr(Schema.String),
	...laterPagesFields(FindingsPage),
})
export type LaterPages = typeof LaterPages.Type

/** The filters a select sets; the search is typed and applied on Enter. */
export const SelectFilter = Schema.Literals(["source", "severity", "status"])
export type SelectFilter = typeof SelectFilter.Type

export const Model = Schema.Struct({
	search: SecurityAllFindingsSearch,
	nowMs: Schema.Finite,
	firstPage: KeyedSchema(FindingsPage, LoadFailure),
	laterPages: LaterPages,
	/** The search field as typed; the URL holds what was applied. */
	searchText: Schema.String,
})
export type Model = typeof Model.Type

export const Message = defineMessageUnion({
	ReadClock: { nowMs: Schema.Finite },
	CompletedFetchFirstPage: { key: Schema.String, result: Schema.Result(FindingsPage, LoadFailure) },
	CompletedFetchNextPage: {
		key: Schema.String,
		generation: Schema.Number,
		/** The offset the page was asked from: an answer for another one is not the next page. */
		offset: Schema.Number,
		result: Schema.Result(FindingsPage, LoadFailure),
	},
	ClickedRetry: {},
	ClickedLoadMore: {},
	ChangedFilter: { filter: SelectFilter, value: Schema.String },
	ChangedSearchText: { value: Schema.String },
	SubmittedSearch: {},
	ClearedSearch: {},
	ClickedClearFilters: {},
})
export type Message = typeof Message.Type
