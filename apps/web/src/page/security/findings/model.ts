import {
	AlertDestinationDocument,
	SecurityFindingOwner,
	SecurityFindingOwnersResponse,
	SecurityFindingLinearResponse,
	SecurityFindingPolicy,
	SecurityFindingsListResponse,
	SecurityFindingTicket,
	SecurityFindingTicketUnlinkResponse,
	SecurityFindingTrackingResponse,
} from "@maple/domain/http"
import { SecurityAreaLiteral } from "@maple/domain/mcp-outputs"
import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import * as Dialog from "@maple/views/ui/dialog"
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
export const SelectFilter = Schema.Literals(["source", "severity", "status", "owner", "overdue"])
export type SelectFilter = typeof SelectFilter.Type

/** What a write saved for a row, shown until the list reads it back. */
export const TrackingOverride = Schema.Struct({
	owner: Schema.NullOr(SecurityFindingOwner),
	/** The hand-set date; null follows the policy. */
	dueAt: Schema.NullOr(Schema.Finite),
})
export type TrackingOverride = typeof TrackingOverride.Type

/** The policy dialog's fields as typed. */
export const PolicyDraft = Schema.Struct({
	critical: Schema.String,
	high: Schema.String,
	medium: Schema.String,
	low: Schema.String,
	destinationIds: Schema.Array(Schema.String),
})
export type PolicyDraft = typeof PolicyDraft.Type

/** The severities a policy gives a deadline. */
export const DueSeverity = Schema.Literals(["critical", "high", "medium", "low"])
export type DueSeverity = typeof DueSeverity.Type

export const Model = Schema.Struct({
	search: SecurityAllFindingsSearch,
	nowMs: Schema.Finite,
	firstPage: KeyedSchema(FindingsPage, LoadFailure),
	laterPages: LaterPages,
	/** The search field as typed; the URL holds what was applied. */
	searchText: Schema.String,
	/** Members who can own findings; null until read or when the read failed. */
	owners: Schema.NullOr(SecurityFindingOwnersResponse.fields.owners),
	/** The org's due-date policy; null until read. */
	policy: Schema.NullOr(SecurityFindingPolicy),
	/** Writes made on this page, by row key, over what the list read. */
	overrides: Schema.Record(Schema.String, TrackingOverride),
	/** Rows with a write in flight. */
	saving: Schema.Array(Schema.String),
	policyDialog: Dialog.Model,
	policyDraft: Schema.NullOr(PolicyDraft),
	isSavingPolicy: Schema.Boolean,
	/** The org's alert destinations, read while the policy dialog is open. */
	destinations: Schema.NullOr(Schema.Array(AlertDestinationDocument)),
	/** Linear for findings; null until read or when the read failed. */
	linear: Schema.NullOr(SecurityFindingLinearResponse),
	/** Issues filed (or null: unlinked) on this page, by row key, until the list reads them back. */
	tickets: Schema.Record(Schema.String, Schema.NullOr(SecurityFindingTicket)),
	/** The row key whose issue is being unlinked. */
	unlinkingKey: Schema.NullOr(Schema.String),
	ticketDialog: Dialog.Model,
	/** The finding the issue dialog files for. */
	ticketTarget: Schema.NullOr(
		Schema.Struct({ source: SecurityAreaLiteral, findingKey: Schema.String, title: Schema.String }),
	),
	ticketTeamId: Schema.String,
	isCreatingTicket: Schema.Boolean,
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
	CompletedFetchOwners: { result: Schema.Result(SecurityFindingOwnersResponse, LoadFailure) },
	CompletedFetchPolicy: { result: Schema.Result(SecurityFindingPolicy, LoadFailure) },
	/** `value`: a user id, or empty to unassign. */
	ChangedOwner: { source: SecurityAreaLiteral, findingKey: Schema.String, value: Schema.String },
	/** `value`: a `YYYY-MM-DD` day, or empty to follow the policy. */
	ChangedDueDate: { source: SecurityAreaLiteral, findingKey: Schema.String, value: Schema.String },
	CompletedSetTracking: {
		rowKey: Schema.String,
		result: Schema.Result(SecurityFindingTrackingResponse, LoadFailure),
	},
	ClickedEditPolicy: {},
	GotPolicyDialogMessage: { message: Dialog.Message },
	ChangedPolicyDays: { severity: DueSeverity, value: Schema.String },
	ToggledOverdueDestination: { destinationId: Schema.String },
	SubmittedPolicy: {},
	CompletedSavePolicy: { result: Schema.Result(SecurityFindingPolicy, LoadFailure) },
	UpdatedDestinations: { destinations: Schema.Array(AlertDestinationDocument) },
	CompletedFetchLinear: { result: Schema.Result(SecurityFindingLinearResponse, LoadFailure) },
	ClickedCreateIssue: { source: SecurityAreaLiteral, findingKey: Schema.String, title: Schema.String },
	GotTicketDialogMessage: { message: Dialog.Message },
	ChangedTicketTeam: { teamId: Schema.String },
	SubmittedTicket: {},
	ClickedUnlinkIssue: { source: SecurityAreaLiteral, findingKey: Schema.String },
	CompletedUnlinkTicket: {
		rowKey: Schema.String,
		result: Schema.Result(SecurityFindingTicketUnlinkResponse, LoadFailure),
	},
	CompletedCreateTicket: {
		rowKey: Schema.String,
		result: Schema.Result(SecurityFindingTicket, LoadFailure),
	},
})
export type Message = typeof Message.Type
