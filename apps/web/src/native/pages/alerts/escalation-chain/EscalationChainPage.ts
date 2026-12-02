// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/alerts/escalation-chains/new` and `/:chainId`: the chain editor, the chain as a column of sentence cards. */
import { Component } from "@effect/ui"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { failureMessage, type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { CHAIN_NOT_FOUND_CODE, routingTabHref } from "../../../../page/alerts/shared/escalation-chains"
import { denialReason } from "../../../../page/kit/session-grants"
import { appRequestsLayer } from "../../../app-requests"
import { onIslandEvents, reportBlocking, reportBreadcrumbs } from "../../../chrome"
import { ChainDeleteConfirm, chainDeleteConfirm } from "../../../kit/ChainDeleteConfirm"
import { DashboardPage } from "../../../kit/DashboardPage"
import { ManagersOnlyPage } from "../../../kit/FormSection"
import { ResourceNotFound } from "../../../kit/ResourceNotFound"
import { AlertDestinationRows } from "../../../queries/alerts"
import {
	ListOnCallSchedules,
	RefreshEscalationChain,
	RetrieveEscalationChain,
} from "../../../queries/escalation"
import { ListOrgMembers } from "../../../queries/oncall"
import { AlertRuleRows } from "../../../queries/overview"
import { ReadSessionGrants } from "../../../queries/session-grants"
import {
	canManage,
	CHAIN_BREADCRUMBS,
	DELETE_DIALOG_ID,
	editingIdOf,
	ENTRY_MODEL,
	EscalationChainDef,
	type EscalationChainProps,
	formOf,
	grantsOf,
	isBadIdOf,
	isBlocking,
	isSessionLoaded,
	LEAVE_DIALOG_ID,
	type Queries,
	rulesOf,
	valueOf,
} from "./def"
import { formIssues } from "./form"
import { DeleteChain, EscalationChainMessage as Msg, SaveChain } from "./messages"
import { escalationChainUpdate } from "./update"
import { Aside } from "./view-aside"
import { ChainColumn } from "./view-steps"
import type { ChainView, H } from "./view-targets"

/** The page's name: the chain as last read, or "New escalation chain". A URL id that is no chain's is not a new one. */
export const chainTitle = (props: EscalationChainProps, existing: Queries["existing"]): string =>
	props.chainId === null ? "New escalation chain" : (valueOf(existing)?.name ?? "Escalation chain")

const HEADER_DESCRIPTION =
	"Page step by step until someone acknowledges. Acknowledging pauses it, resolving ends it."

const NotFound = (h: H) =>
	ResourceNotFound(h, {
		title: "Escalation chain not found",
		description: "It may have been deleted, or the link is wrong.",
		back: { href: routingTabHref(), label: "Back to routing" },
	})

/** "Delete {chain}?": lists the rules that start it, which the API makes move off it first. */
const DeleteDialog = (h: H, v: ChainView, title: string, confirm: ChainDeleteConfirm<Msg>) =>
	ConfirmDialog(h, {
		id: DELETE_DIALOG_ID,
		open: v.model.isDeleteOpen,
		onClose: Msg.RequestedCloseDeleteDialog(),
		title: `Delete ${title}?`,
		description: confirm.description,
		children: [
			confirm.ruleList,
			v.model.deleteError !== null &&
				Alert(h, { variant: "crit", size: "sm" }).children(
					Icon(h, "CircleXmarkIcon"),
					AlertTitle(h).children("Couldn't delete chain"),
					AlertDescription(h).children(v.model.deleteError),
				),
		],
		confirmLabel: "Delete chain",
		isPending: v.model.isDeleting,
		isConfirmDisabled: confirm.isInUse,
		onConfirm: Msg.ClickedConfirmDelete(),
	})

/** "Unsaved changes": a link, Back or Cancel held while the form has edits. */
const LeaveDialog = (h: H, v: ChainView) =>
	ConfirmDialog(h, {
		id: LEAVE_DIALOG_ID,
		open: v.model.isLeaveOpen,
		onClose: Msg.RequestedCloseLeaveDialog(),
		title: "Unsaved changes",
		description: "This chain has changes you have not saved. Leave without saving them?",
		cancelLabel: "Stay",
		confirmLabel: "Discard changes",
		onConfirm: Msg.ClickedDiscard(),
	})

const Actions = (h: H, v: ChainView) =>
	v.mayManage
		? HStack(h, { gap: "2" }).children(
				Button(h, { variant: "outline" }, ["Cancel"]).on("click", Msg.ClickedCancel()),
				Button(h, { isLoading: v.model.isSaving }, [v.isEdit ? "Save chain" : "Create chain"]).on(
					"click",
					Msg.ClickedSave(),
				),
			)
		: LinkButton(h, { variant: "outline", href: routingTabHref() }, ["Back to routing"])

const Notices = (h: H, v: ChainView) => [
	!v.mayManage &&
		Alert(h, { variant: "info", size: "sm" }).children(
			Icon(h, "ShieldIcon"),
			AlertTitle(h).children("Your role can't change this"),
			AlertDescription(h).children(denialReason("oncall:manage")),
		),
	v.model.saveFailure !== null &&
		Alert(h, { variant: "crit", size: "sm" }).children(
			Icon(h, "CircleXmarkIcon"),
			AlertTitle(h).children(v.isEdit ? "Couldn't save chain" : "Couldn't create chain"),
			AlertDescription(h).children(
				v.model.saveFailure.code === CHAIN_NOT_FOUND_CODE
					? "This chain no longer exists. Someone deleted it while you were editing."
					: failureMessage(v.model.saveFailure),
			),
		),
	v.model.isShowingErrors &&
		formIssues(v.form).length > 0 &&
		Typography(h, { size: "sm", tone: "destructive", as: "p" })
			.attr("role", "status")
			.children("Fix the highlighted fields to save the chain."),
]

const failureOf = (result: Queries["existing"]): LoadFailure | null =>
	AsyncResult.matchWithError(result, {
		onInitial: () => null,
		onError: (failure): LoadFailure | null => failure,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
		onSuccess: () => null,
	})

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const escalationChainImpl: Parameters<typeof EscalationChainDef.make>[0] = {
	init: ($) => $.set(ENTRY_MODEL),
	update: escalationChainUpdate,
	subscriptions: ($) => [
		reportBreadcrumbs([...CHAIN_BREADCRUMBS, { label: chainTitle($.props, $.queries.existing) }]),
		reportBlocking(isBlocking($)),
		onIslandEvents<Msg>({ blockedNavigation: (url) => Msg.BlockedNavigation({ url }) }),
	],
	view: (h, model) => {
		const props = h.props
		const isEdit = editingIdOf(props) !== null
		const title = chainTitle(props, h.queries.existing)
		const header = { title, description: HEADER_DESCRIPTION }
		const loading = DashboardPage(h, header, [
			Skeleton(h, { className: "h-24 w-full" }),
			Skeleton(h, { className: "h-80 w-full" }),
		])
		if (isBadIdOf(props)) return DashboardPage(h, header, [NotFound(h)])
		if (!isSessionLoaded(props, h.queries.grants)) return loading
		const mayManage = canManage(props, h.queries.grants)
		// Nothing to read on a new chain: a viewer who cannot create one is told who can.
		if (!isEdit && !mayManage)
			return ManagersOnlyPage(h, {
				header,
				permission: "oncall:manage",
				back: { href: routingTabHref(), label: "Back to routing" },
			})
		const failure = failureOf(h.queries.existing)
		if (isEdit && failure !== null)
			return DashboardPage(h, header, [
				failure.code === CHAIN_NOT_FOUND_CODE
					? NotFound(h)
					: ErrorState(h, {
							failure,
							title: "Couldn't load the chain",
							onRetry: Msg.ClickedRetryExisting(),
						}),
			])
		const form = formOf({ model, props, queries: h.queries })
		if (form === null) return loading
		const chain = valueOf(h.queries.existing)
		const v: ChainView = {
			model,
			form,
			chain,
			isEdit,
			mayManage,
			grants: grantsOf(props, h.queries.grants).grants,
			members: valueOf(h.queries.members),
			isMembersFailed: AsyncResult.isFailure(h.queries.members),
			schedules: valueOf(h.queries.schedules),
			isSchedulesFailed: AsyncResult.isFailure(h.queries.schedules),
			destinations: valueOf(h.queries.destinations),
			rules: rulesOf(h.queries.rules),
		}
		return DashboardPage(h, { ...header, actions: Actions(h, v) }, [
			VStack(h, { gap: "4" }).children(
				...Notices(h, v),
				h.div
					.class("grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-start")
					.children(ChainColumn(h, v), Aside(h, v)),
			),
			DeleteDialog(h, v, title, chainDeleteConfirm(h, Option.fromNullishOr(chain), v.rules)),
			LeaveDialog(h, v),
		])
	},
}

export const EscalationChainPageNoDeps = EscalationChainDef.make(escalationChainImpl)

export const EscalationChainPage = EscalationChainPageNoDeps.pipe(
	Component.provide([
		RetrieveEscalationChain.layer,
		ListOnCallSchedules.layer,
		ListOrgMembers.layer,
		AlertDestinationRows.layer,
		AlertRuleRows.layer,
		ReadSessionGrants.layer,
		RefreshEscalationChain.layer,
		SaveChain.layer,
		DeleteChain.layer,
		...appRequestsLayer,
	]),
)
