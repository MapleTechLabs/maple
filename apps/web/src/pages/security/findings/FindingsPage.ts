/**
 * `/security/findings` (Effect UI): every Security source's findings on one list, worst first,
 * under the URL's filters. Each row links to its source's own page.
 */
import type { SecurityArea } from "@maple/domain/security-findings"
import { UserId } from "@maple/primitives"
import type { View } from "effect/ui"
import { Command, Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { rowsToAlertDestinationDocuments } from "@maple/web-data/collections/alerts"
import { Array as Arr, Record as Rec, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute, hrefOf } from "../../../route"
import { SecurityAllFindingsSearch } from "../../../route/search"
import { appRequestsLayer, CloseRailSheet, Navigate, toast } from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { railSheetsOf } from "../../../kit/DashboardPage"
import { AlertDestinationRows } from "../../../queries/alerts"
import {
	GetFindingLinear,
	GetFindingPolicy,
	ListFindingOwners,
	ListSecurityFindings,
	ReadFindingsClock,
} from "../../../queries/security-findings"
import { PlaceholderRows } from "../Parts"
import { SECURITY_RAIL, SecurityLayout } from "../SecurityLayout"
import { breadcrumbsOf, securityRailFlags } from "../sources"
import { dayToMs, draftOf, policyOfDraft, screenOf, SEARCH_MAX_LENGTH } from "./derive"
import {
	CreateFindingIssue,
	FindingsMessage as Msg,
	FindingsModel,
	RetryFindings,
	SaveFindingPolicy,
	type SelectFilter,
	SetFindingTracking,
	UnlinkFindingIssue,
	WaitDueDateSettle,
} from "./messages"
import { Disabled, Forbidden, type ListState, LoadedBody } from "./view-body"
import { PolicyDialog, TicketDialog } from "./view-dialogs"
import type { FindingsView } from "./view-list"
import { successValueOf as valueOrNull } from "../../../queries/result"

export const FindingsProps = nativePageProps({ search: SecurityAllFindingsSearch })
type FindingsProps = typeof FindingsProps.Type
type Search = SecurityAllFindingsSearch

const orgArgs = (props: FindingsProps) => ({ orgId: props.context.orgId })

const FindingsDef = Html.component({
	name: "SecurityAllFindingsPage",
	props: FindingsProps,
	model: FindingsModel,
	message: Msg,
	queries: {
		clock: { query: ReadFindingsClock, args: ({ props }) => orgArgs(props) },
		list: {
			query: ListSecurityFindings,
			args: ({ props }) => ({ ...orgArgs(props), search: props.search }),
			// A fresh first page carries this page's writes, so they stop shadowing it.
			onChange: (result) =>
				AsyncResult.isSuccess(result) && !result.waiting && result.value.pages.length === 1
					? Msg.ReadList()
					: undefined,
		},
		owners: { query: ListFindingOwners, args: ({ props }) => orgArgs(props) },
		policy: { query: GetFindingPolicy, args: ({ props }) => orgArgs(props) },
		linear: { query: GetFindingLinear, args: ({ props }) => orgArgs(props) },
		// Destinations for overdue notices, read only while the due-date dialog is open.
		destinations: {
			query: AlertDestinationRows,
			args: ({ props, model }) => (model.isPolicyOpen ? orgArgs(props) : undefined),
		},
	},
})

type Impl = Parameters<typeof FindingsDef.make>[0]
type Queries = Parameters<Parameters<typeof FindingsDef.view>[0]>[0]["queries"]

/** A draft survives only while the applied search is the one it was typed over. */
const searchTextOf = (model: FindingsModel, search: Search): string =>
	model.searchDraft !== null && model.searchDraft.over === (search.q ?? "")
		? model.searchDraft.text
		: (search.q ?? "")

const navigate = (search: Search) =>
	Navigate.make({ url: hrefOf(AppRoute.SecurityFindings({ search })), isReplace: false })

/** `search` with one filter set, or dropped when the value is empty. */
const withFilter = (search: Search, filter: SelectFilter | "q", value: string): Search => {
	const { [filter]: _dropped, ...rest } = search
	return value === "" ? rest : { ...rest, [filter]: value }
}

const rowKey = (source: SecurityArea, findingKey: string) => `${source}:${findingKey}`

const canLoadMore = (list: Queries["list"]): boolean =>
	AsyncResult.isSuccess(list) &&
	!list.waiting &&
	(list.value.more._tag === "Available" || list.value.more._tag === "Failed")

/** The write for a row's owner or due date, or null while one is already in flight for it. */
const trackingWrite = (
	model: FindingsModel,
	source: SecurityArea,
	findingKey: string,
	change: Readonly<{ owner?: UserId | null; dueAt?: number | null }>,
) => {
	const key = rowKey(source, findingKey)
	if (Arr.contains(model.saving, key)) return null
	return {
		saving: [...model.saving, key],
		command: SetFindingTracking.make({ request: { source, findingKey, ...change } }).pipe(
			Command.match({
				onSuccess: (saved) => Msg.SucceededSetTracking({ rowKey: key, saved }),
				onFailure: (failure) => Msg.FailedSetTracking({ rowKey: key, failure }),
			}),
		),
	}
}

const update: Impl["update"] = {
	ReadList: ($) =>
		Rec.isEmptyRecord($.model.overrides) && Rec.isEmptyRecord($.model.tickets)
			? $.model
			: $.evolve({ overrides: {}, tickets: {} }),
	ClickedRetry: ($) => $.run(RetryFindings.make({})),
	ClickedLoadMore: ($) => (canLoadMore($.queries.list) ? $.loadMore("list") : $.model),
	// A filter applies what the URL holds; an unsubmitted draft goes back to the applied search.
	ChangedFilter: ($, { filter, value }) =>
		$.evolve({ searchDraft: null }).run(navigate(withFilter($.props.search, filter, value))),
	ChangedSearchText: ($, { value }) =>
		$.evolve({ searchDraft: { text: value, over: $.props.search.q ?? "" } }),
	SubmittedSearch: ($) =>
		$.run(
			navigate(
				withFilter(
					$.props.search,
					"q",
					Str.slice(0, SEARCH_MAX_LENGTH)(Str.trim(searchTextOf($.model, $.props.search))),
				),
			),
		),
	ClearedSearch: ($) =>
		$.props.search.q === undefined
			? $.evolve({ searchDraft: null })
			: $.evolve({ searchDraft: null }).run(navigate(withFilter($.props.search, "q", ""))),
	ClickedClearFilters: ($) => $.evolve({ searchDraft: null }).run(navigate({})),
	ChangedOwner: ($, { source, findingKey, value }) => {
		const write = trackingWrite($.model, source, findingKey, {
			owner: value === "" ? null : UserId.make(value),
		})
		return write === null ? $.model : $.evolve({ saving: write.saving }).run(write.command)
	},
	ChangedDueDate: ($, { source, findingKey, value }) =>
		value !== "" && dayToMs(value) === null
			? $.model
			: $.evolve({ dueDrafts: { ...$.model.dueDrafts, [rowKey(source, findingKey)]: value } }).run(
					WaitDueDateSettle.make({ source, findingKey, value }),
				),
	SettledDueDate: ($, { source, findingKey, value }) => {
		const key = rowKey(source, findingKey)
		if ($.model.dueDrafts[key] !== value) return $.model
		const write = trackingWrite($.model, source, findingKey, {
			dueAt: value === "" ? null : dayToMs(value),
		})
		// The row's owner is still saving: the date goes after it.
		return write === null
			? $.run(WaitDueDateSettle.make({ source, findingKey, value }))
			: $.evolve({ saving: write.saving, dueDrafts: Rec.remove(key) }).run(write.command)
	},
	SucceededSetTracking: ($, { rowKey: key, saved }) =>
		$.evolve({
			saving: Arr.filter((each) => each !== key),
			overrides: (overrides) => ({ ...overrides, [key]: { owner: saved.owner, dueAt: saved.dueAt } }),
		}),
	FailedSetTracking: ($, { rowKey: key, failure }) =>
		$.evolve({ saving: Arr.filter((each) => each !== key) }).run(
			toast("error", "Couldn't save the finding", failure.message),
		),
	ClickedEditPolicy: ($) => {
		const policy = valueOrNull($.queries.policy)
		return policy === null ? $.model : $.evolve({ isPolicyOpen: true, policyDraft: draftOf(policy) })
	},
	ClosedPolicy: ($) => ($.model.isSavingPolicy ? $.model : $.evolve({ isPolicyOpen: false })),
	ChangedPolicyDays: ($, { severity, value }) =>
		$.model.policyDraft === null
			? $.model
			: $.evolve({ policyDraft: { ...$.model.policyDraft, [severity]: value } }),
	ToggledOverdueDestination: ($, { destinationId }) => {
		const draft = $.model.policyDraft
		if (draft === null) return $.model
		const destinationIds = Arr.contains(draft.destinationIds, destinationId)
			? Arr.filter(draft.destinationIds, (id) => id !== destinationId)
			: [...draft.destinationIds, destinationId]
		return $.evolve({ policyDraft: { ...draft, destinationIds } })
	},
	SubmittedPolicy: ($) => {
		const policy = $.model.policyDraft === null ? null : policyOfDraft($.model.policyDraft)
		if (policy === null || $.model.isSavingPolicy) return $.model
		return $.evolve({ isSavingPolicy: true }).run(
			SaveFindingPolicy.make({ policy }).pipe(
				Command.match({
					onSuccess: () => Msg.SucceededSavePolicy(),
					onFailure: (failure) => Msg.FailedSavePolicy({ failure }),
				}),
			),
		)
	},
	// Policy dates move on every row: the save reads the list and the policy again.
	SucceededSavePolicy: ($) => $.evolve({ isSavingPolicy: false, isPolicyOpen: false, policyDraft: null }),
	FailedSavePolicy: ($, { failure }) =>
		$.evolve({ isSavingPolicy: false }).run(
			toast("error", "Couldn't save the due dates", failure.message),
		),
	ClickedCreateIssue: ($, { source, findingKey, title }) => {
		const linear = valueOrNull($.queries.linear)
		if (linear === null || !linear.connected) return $.model
		const teamId = $.model.lastTeamId ?? linear.defaultTeamId ?? linear.teams[0]?.id ?? ""
		return $.evolve({
			isTicketOpen: true,
			ticketTarget: { source, findingKey, title },
			ticketTeamId: teamId,
		})
	},
	ClosedTicket: ($) => ($.model.isCreatingTicket ? $.model : $.evolve({ isTicketOpen: false })),
	ChangedTicketTeam: ($, { teamId }) => $.evolve({ ticketTeamId: teamId }),
	SubmittedTicket: ($) => {
		const target = $.model.ticketTarget
		if (target === null || $.model.ticketTeamId === "" || $.model.isCreatingTicket) return $.model
		const key = rowKey(target.source, target.findingKey)
		return $.evolve({ isCreatingTicket: true }).run(
			CreateFindingIssue.make({
				request: {
					source: target.source,
					findingKey: target.findingKey,
					teamId: $.model.ticketTeamId,
				},
			}).pipe(
				Command.match({
					onSuccess: (ticket) => Msg.SucceededCreateTicket({ rowKey: key, ticket }),
					onFailure: (failure) => Msg.FailedCreateTicket({ failure }),
				}),
			),
		)
	},
	SucceededCreateTicket: ($, { rowKey: key, ticket }) =>
		$.evolve({
			isCreatingTicket: false,
			isTicketOpen: false,
			ticketTarget: null,
			tickets: (tickets) => ({ ...tickets, [key]: ticket }),
			// The team just used is the one offered next.
			lastTeamId: $.model.ticketTeamId,
		}).run(toast("success", `Created ${ticket.identifier}`)),
	FailedCreateTicket: ($, { failure }) =>
		$.evolve({ isCreatingTicket: false }).run(
			toast("error", "Couldn't create the Linear issue", failure.message),
		),
	ClickedUnlinkIssue: ($, { source, findingKey }) => {
		if ($.model.unlinkingKey !== null) return $.model
		const key = rowKey(source, findingKey)
		return $.evolve({ unlinkingKey: key }).run(
			UnlinkFindingIssue.make({ request: { source, findingKey } }).pipe(
				Command.match({
					onSuccess: (response) => Msg.SucceededUnlinkTicket({ rowKey: key, response }),
					onFailure: (failure) => Msg.FailedUnlinkTicket({ failure }),
				}),
			),
		)
	},
	SucceededUnlinkTicket: ($, { rowKey: key }) =>
		$.evolve({ unlinkingKey: null, tickets: (tickets) => ({ ...tickets, [key]: null }) }).run(
			toast("success", "Unlinked the Linear issue"),
		),
	FailedUnlinkTicket: ($, { failure }) =>
		$.evolve({ unlinkingKey: null }).run(
			toast("error", "Couldn't unlink the Linear issue", failure.message),
		),
	ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
}

const listStateOf = (list: Queries["list"]): ListState =>
	AsyncResult.isSuccess(list)
		? { findings: list.value.items, isRefetching: list.waiting, more: list.value.more._tag }
		: { findings: [], isRefetching: false, more: "End" }

const view: Impl["view"] = (h, model) => {
	const { props, queries } = h
	const frame = <const C extends View.Children<Msg>>(children: C) =>
		SecurityLayout(
			h,
			{
				...securityRailFlags(props.context),
				source: "findings",
				rails: railSheetsOf(props, Msg.ClosedRailSheet()),
			},
			children,
		)
	const screen = screenOf(queries.list)
	switch (screen._tag) {
		case "Loading":
			return frame([PlaceholderRows(h, 6)])
		case "Forbidden":
			return frame([Forbidden(h)])
		case "Disabled":
			return frame([Disabled(h)])
		case "Failed":
			return frame([
				ErrorState(h, {
					failure: screen.failure,
					title: "Couldn't load security findings",
					onRetry: Msg.ClickedRetry(),
				}),
			])
		case "Loaded": {
			const owners = valueOrNull(queries.owners)
			const linear = valueOrNull(queries.linear)
			const rows = valueOrNull(queries.destinations)
			const findingsView: FindingsView = {
				model,
				search: props.search,
				searchText: searchTextOf(model, props.search),
				owners: owners === null ? null : owners.owners,
				policy: valueOrNull(queries.policy),
				linear,
				nowMs: valueOrNull(queries.clock) ?? 0,
				timeZone: props.context.timeZone,
			}
			return frame([
				...LoadedBody(h, findingsView, screen.page, listStateOf(queries.list)),
				PolicyDialog(h, model, rows === null ? null : rowsToAlertDestinationDocuments(rows)),
				TicketDialog(h, model, linear),
			])
		}
	}
}

const subscriptions: Impl["subscriptions"] = () => [
	reportBreadcrumbs(breadcrumbsOf("findings")),
	reportRails(SECURITY_RAIL),
]

/** The page entered with `seed` over its entry Model, for tests and labs. */
export const seededFindingsPage = (seed: Partial<FindingsModel> = {}) =>
	FindingsDef.make({
		init: ($) =>
			$.set({
				searchDraft: null,
				overrides: {},
				dueDrafts: {},
				saving: [],
				isPolicyOpen: false,
				policyDraft: null,
				isSavingPolicy: false,
				tickets: {},
				unlinkingKey: null,
				isTicketOpen: false,
				ticketTarget: null,
				ticketTeamId: "",
				isCreatingTicket: false,
				lastTeamId: null,
				...seed,
			}),
		update,
		subscriptions,
		view,
	})

export const FindingsPageNoDeps = seededFindingsPage()

/** The page with its reads and writes. */
export const FindingsPage = FindingsPageNoDeps.pipe(
	Component.provide([
		ReadFindingsClock.layer,
		ListSecurityFindings.layer,
		ListFindingOwners.layer,
		GetFindingPolicy.layer,
		GetFindingLinear.layer,
		AlertDestinationRows.layer,
		RetryFindings.layer,
		SetFindingTracking.layer,
		SaveFindingPolicy.layer,
		CreateFindingIssue.layer,
		UnlinkFindingIssue.layer,
		...appRequestsLayer,
	]),
)
