import type { SecurityArea } from "@maple/domain/mcp-outputs"
import * as Keyed from "@maple/views/data/keyed"
import { requestKey } from "@maple/views/data/request-key"
import * as Dialog from "@maple/views/ui/dialog"
import { Array as Arr, Result, String as Str } from "effect"
import { Command } from "foldkit"
import { UserId } from "@maple/primitives"
import { AppRoute, hrefOf } from "../../../route"
import { type PageContext, PageOutMessage, type PageReturn } from "../../contract"
import { appendedPage, fetchingNext, freshLaterPages } from "@maple/views/data/infinite-pages"
import { chain, slotStep } from "../../kit/keyed-step"
import {
	CreateLinearIssue,
	UnlinkTicket,
	FetchFirstPage,
	FetchLinear,
	FetchNextPage,
	FetchOwners,
	FetchPolicy,
	ReadFindingsClock,
	SavePolicy,
	SetTracking,
} from "./command"
import { dayToMs, draftOf, nextOffsetOf, policyOfDraft, SEARCH_MAX_LENGTH } from "./derive"
import { type LaterPages, Message, type Model, type Search, type SelectFilter } from "./model"

type Return = PageReturn<Model, Message>

export type SecurityFindingsRoute = Extract<AppRoute, { readonly _tag: "SecurityFindings" }>

const freshPages = (key: string | null, generation: number): LaterPages => ({
	key,
	...freshLaterPages(generation),
})

/** The first page under the URL's filters; new filters, or a refresh, start the later pages over. */
const readFirstPage = (model: Model, context: PageContext, mode: Keyed.ReadMode): Return => {
	const key = requestKey(context.orgId, "securityFindings.list", model.search)
	const laterPages =
		model.laterPages.key === key && mode === "Load"
			? model.laterPages
			: freshPages(key, model.laterPages.generation + 1)
	return slotStep(
		{ ...model, laterPages },
		model.firstPage,
		(firstPage) => ({ firstPage }),
		key,
		mode,
		(next) => FetchFirstPage({ key: next, search: model.search }),
	)
}

const fetchNext = (model: Model): Return => {
	const offset = nextOffsetOf(model)
	const { laterPages } = model
	if (
		offset === null ||
		laterPages.key === null ||
		laterPages.isFetching ||
		!Keyed.canExtend(model.firstPage)
	)
		return { model }
	return {
		model: { ...model, laterPages: fetchingNext(laterPages) },
		commands: [
			FetchNextPage({
				key: laterPages.key,
				generation: laterPages.generation,
				search: model.search,
				offset,
			}),
		],
	}
}

const navigate = (model: Model, search: Search): Return => ({
	model,
	outMessage: PageOutMessage.RequestedNavigation({
		url: hrefOf(AppRoute.SecurityFindings({ search })),
		isReplace: false,
	}),
})

/** `search` with one filter set, or dropped when the value is empty. */
const withFilter = (search: Search, filter: SelectFilter | "q", value: string): Search => {
	const { [filter]: _dropped, ...rest } = search
	return value === "" ? rest : { ...rest, [filter]: value }
}

const toast = (type: "success" | "error", title: string, description = "") =>
	PageOutMessage.RequestedToast({ type, title, description })

const liftTicketDialog = (model: Model, step: ReturnType<typeof Dialog.update>): Return => ({
	model: { ...model, ticketDialog: step.model },
	commands: Command.mapMessages(step.commands ?? [], (message) =>
		Message.GotTicketDialogMessage({ message }),
	),
})

const liftDialog = (model: Model, step: ReturnType<typeof Dialog.update>): Return => ({
	model: { ...model, policyDialog: step.model },
	commands: Command.mapMessages(step.commands ?? [], (message) =>
		Message.GotPolicyDialogMessage({ message }),
	),
})

const writeTracking = (
	model: Model,
	source: SecurityArea,
	findingKey: string,
	change: Readonly<{ owner?: UserId | null; dueAt?: number | null }>,
): Return => {
	const rowKey = `${source}:${findingKey}`
	if (model.saving.includes(rowKey)) return { model }
	return {
		model: { ...model, saving: [...model.saving, rowKey] },
		commands: [SetTracking({ rowKey, request: { source, findingKey, ...change } })],
	}
}

export const init = (route: SecurityFindingsRoute, context: PageContext): Return => {
	const model: Model = {
		search: route.search,
		nowMs: 0,
		firstPage: Keyed.idle(),
		laterPages: freshPages(null, 0),
		searchText: route.search.q ?? "",
		owners: null,
		policy: null,
		overrides: {},
		saving: [],
		policyDialog: Dialog.init("security-finding-policy", "dialog"),
		policyDraft: null,
		isSavingPolicy: false,
		destinations: null,
		linear: null,
		tickets: {},
		unlinkingKey: null,
		ticketDialog: Dialog.init("security-finding-ticket", "dialog"),
		ticketTarget: null,
		ticketTeamId: "",
		isCreatingTicket: false,
	}
	const start: Return = {
		model,
		commands: [ReadFindingsClock(), FetchOwners(), FetchPolicy(), FetchLinear()],
	}
	return chain(start, (next) => readFirstPage(next, context, "Load"))
}

/** Same instance, other filters: the URL is the state, so the read follows it. */
export const routeChanged = (model: Model, route: SecurityFindingsRoute, context: PageContext): Return => {
	const hasDraft = model.searchText !== (model.search.q ?? "")
	// A draft survives only while the applied search is the same; otherwise the box shows what applies.
	const keepsDraft = hasDraft && route.search.q === model.search.q
	return readFirstPage(
		{
			...model,
			search: route.search,
			searchText: keepsDraft ? model.searchText : (route.search.q ?? ""),
		},
		context,
		"Load",
	)
}

export const update = (model: Model, message: Message, context: PageContext): Return =>
	Message.match(message, {
		ReadClock: ({ nowMs }) => ({ model: { ...model, nowMs } }),
		CompletedFetchFirstPage: ({ key, result }) => {
			const firstPage = Keyed.accept(model.firstPage, key, result)
			// A fresh read carries this page's writes, so they stop shadowing it.
			const isFresh = firstPage !== model.firstPage && Result.isSuccess(result)
			return {
				model: {
					...model,
					firstPage,
					overrides: isFresh ? {} : model.overrides,
					tickets: isFresh ? {} : model.tickets,
				},
			}
		},
		CompletedFetchNextPage: ({ key, generation, offset, result }) =>
			key !== model.laterPages.key ||
			generation !== model.laterPages.generation ||
			offset !== nextOffsetOf(model) ||
			!model.laterPages.isFetching
				? { model }
				: { model: { ...model, laterPages: appendedPage(model.laterPages, result) } },
		ClickedRetry: () =>
			chain({ model, commands: [ReadFindingsClock()] }, (next) =>
				readFirstPage(next, context, "Supersede"),
			),
		ClickedLoadMore: () => fetchNext(model),
		// A filter applies what the URL holds; an unsubmitted draft goes back to the applied search.
		ChangedFilter: ({ filter, value }) =>
			navigate({ ...model, searchText: model.search.q ?? "" }, withFilter(model.search, filter, value)),
		ChangedSearchText: ({ value }) => ({ model: { ...model, searchText: value } }),
		SubmittedSearch: () =>
			navigate(
				model,
				withFilter(model.search, "q", Str.slice(0, SEARCH_MAX_LENGTH)(Str.trim(model.searchText))),
			),
		ClearedSearch: () =>
			model.search.q === undefined
				? { model: { ...model, searchText: "" } }
				: navigate({ ...model, searchText: "" }, withFilter(model.search, "q", "")),
		ClickedClearFilters: () => navigate({ ...model, searchText: "" }, {}),
		CompletedFetchOwners: ({ result }) => ({
			model: { ...model, owners: Result.isSuccess(result) ? result.success.owners : null },
		}),
		CompletedFetchPolicy: ({ result }) => ({
			model: { ...model, policy: Result.isSuccess(result) ? result.success : model.policy },
		}),
		ChangedOwner: ({ source, findingKey, value }) =>
			writeTracking(model, source, findingKey, {
				owner: value === "" ? null : UserId.make(value),
			}),
		ChangedDueDate: ({ source, findingKey, value }) => {
			const dueAt = value === "" ? null : dayToMs(value)
			if (value !== "" && dueAt === null) return { model }
			return writeTracking(model, source, findingKey, { dueAt })
		},
		CompletedSetTracking: ({ rowKey, result }) => {
			const saving = Arr.filter(model.saving, (key) => key !== rowKey)
			return Result.match(result, {
				onSuccess: (saved) => ({
					model: {
						...model,
						saving,
						overrides: {
							...model.overrides,
							[rowKey]: { owner: saved.owner, dueAt: saved.dueAt },
						},
					},
				}),
				onFailure: (failure) => ({
					model: { ...model, saving },
					outMessage: toast("error", "Couldn't save the finding", failure.message),
				}),
			})
		},
		ClickedEditPolicy: () =>
			model.policy === null
				? { model }
				: liftDialog(
						{ ...model, policyDraft: draftOf(model.policy) },
						Dialog.open(model.policyDialog),
					),
		GotPolicyDialogMessage: ({ message: child }) =>
			model.isSavingPolicy && Dialog.isDismissal(child)
				? { model }
				: liftDialog(model, Dialog.update(model.policyDialog, child)),
		ChangedPolicyDays: ({ severity, value }) =>
			model.policyDraft === null
				? { model }
				: { model: { ...model, policyDraft: { ...model.policyDraft, [severity]: value } } },
		ToggledOverdueDestination: ({ destinationId }) => {
			const draft = model.policyDraft
			if (draft === null) return { model }
			const destinationIds = draft.destinationIds.includes(destinationId)
				? Arr.filter(draft.destinationIds, (id) => id !== destinationId)
				: [...draft.destinationIds, destinationId]
			return { model: { ...model, policyDraft: { ...draft, destinationIds } } }
		},
		SubmittedPolicy: () => {
			const policy = model.policyDraft === null ? null : policyOfDraft(model.policyDraft)
			if (policy === null || model.isSavingPolicy) return { model }
			return { model: { ...model, isSavingPolicy: true }, commands: [SavePolicy({ policy })] }
		},
		CompletedSavePolicy: ({ result }) =>
			Result.match(result, {
				// Policy dates move on every row, so the list reads again.
				onSuccess: (policy) =>
					chain(
						liftDialog(
							{ ...model, isSavingPolicy: false, policy, policyDraft: null },
							Dialog.close(model.policyDialog),
						),
						(next) => readFirstPage(next, context, "Supersede"),
					),
				onFailure: (failure) => ({
					model: { ...model, isSavingPolicy: false },
					outMessage: toast("error", "Couldn't save the due dates", failure.message),
				}),
			}),
		UpdatedDestinations: ({ destinations }) => ({ model: { ...model, destinations } }),
		CompletedFetchLinear: ({ result }) => ({
			model: { ...model, linear: Result.isSuccess(result) ? result.success : null },
		}),
		ClickedCreateIssue: ({ source, findingKey, title }) => {
			const linear = model.linear
			if (linear === null || !linear.connected) return { model }
			const teamId = linear.defaultTeamId ?? linear.teams[0]?.id ?? ""
			return liftTicketDialog(
				{ ...model, ticketTarget: { source, findingKey, title }, ticketTeamId: teamId },
				Dialog.open(model.ticketDialog),
			)
		},
		GotTicketDialogMessage: ({ message: child }) =>
			model.isCreatingTicket && Dialog.isDismissal(child)
				? { model }
				: liftTicketDialog(model, Dialog.update(model.ticketDialog, child)),
		ChangedTicketTeam: ({ teamId }) => ({ model: { ...model, ticketTeamId: teamId } }),
		SubmittedTicket: () => {
			const target = model.ticketTarget
			if (target === null || model.ticketTeamId === "" || model.isCreatingTicket) return { model }
			return {
				model: { ...model, isCreatingTicket: true },
				commands: [
					CreateLinearIssue({
						rowKey: `${target.source}:${target.findingKey}`,
						request: {
							source: target.source,
							findingKey: target.findingKey,
							teamId: model.ticketTeamId,
						},
					}),
				],
			}
		},
		ClickedUnlinkIssue: ({ source, findingKey }) =>
			model.unlinkingKey !== null
				? { model }
				: {
						model: { ...model, unlinkingKey: `${source}:${findingKey}` },
						commands: [
							UnlinkTicket({
								rowKey: `${source}:${findingKey}`,
								request: { source, findingKey },
							}),
						],
					},
		CompletedUnlinkTicket: ({ rowKey, result }) =>
			Result.match(result, {
				onSuccess: () => ({
					model: { ...model, unlinkingKey: null, tickets: { ...model.tickets, [rowKey]: null } },
					outMessage: toast("success", "Unlinked the Linear issue"),
				}),
				onFailure: (failure) => ({
					model: { ...model, unlinkingKey: null },
					outMessage: toast("error", "Couldn't unlink the Linear issue", failure.message),
				}),
			}),
		CompletedCreateTicket: ({ rowKey, result }) =>
			Result.match(result, {
				onSuccess: (ticket) => ({
					...liftTicketDialog(
						{
							...model,
							isCreatingTicket: false,
							ticketTarget: null,
							tickets: { ...model.tickets, [rowKey]: ticket },
							// The team just used is the one offered next.
							linear:
								model.linear === null
									? null
									: { ...model.linear, defaultTeamId: model.ticketTeamId },
						},
						Dialog.close(model.ticketDialog),
					),
					outMessage: toast("success", `Created ${ticket.identifier}`),
				}),
				onFailure: (failure) => ({
					model: { ...model, isCreatingTicket: false },
					outMessage: toast("error", "Couldn't create the Linear issue", failure.message),
				}),
			}),
	})
