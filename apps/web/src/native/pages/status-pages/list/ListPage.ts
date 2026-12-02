// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/status-pages`: every status page of the org, one card each; the builder's on-ramp when there is none. */
import { StatusPageId } from "@maple/domain"
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { emptyFrameClass } from "@maple/views/ui/empty.helpers"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { StatusPageSummary } from "../../../../page/status-pages/shared/derive"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { GatedControl } from "../../../kit/GatedControl"
import { PageDocsLink } from "../../../kit/SignalEmptyState"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ListStatusPageSummaries } from "../../../queries/status-pages"
import {
	newStatusPageHref,
	publicAddressOf,
	publicPageLink,
	publicUrlOf,
	STATUS_PAGE_BASE_URL,
	statusPageHref,
	statusPageViewHref,
} from "../api"
import { OPEN_PREVIEW_VALUE, OPEN_PUBLIC_VALUE } from "../open-page"
import {
	ComputeListOrgKey,
	DeleteListedPage,
	ListMessage,
	OpenPageInNewTab,
	ReadListClock,
	RetryStatusPages,
} from "./messages"
import { PageCard } from "./view-components"

export const ListProps = nativePageProps({})
type ListProps = typeof ListProps.Type

export const ListModel = Schema.Struct({
	nowMs: Schema.NullOr(Schema.Number),
	/** `statusPageOrgKey` of the org, none until computed: the address is `/s/<org key>/<slug>`. */
	orgKey: Schema.Option(Schema.String),
	/** The page the delete dialog asks about; the dialog is open while one is set. */
	deletingPageId: Schema.NullOr(StatusPageId),
	isDeleting: Schema.Boolean,
})
export type ListModel = typeof ListModel.Type

export const LIST_INITIAL: ListModel = {
	nowMs: null,
	orgKey: Option.none(),
	deletingPageId: null,
	isDeleting: false,
}

export const DELETE_DIALOG_ID = "status-pages-delete"

const ListDef = Html.component({
	name: "StatusPagesList",
	props: ListProps,
	model: ListModel,
	message: ListMessage,
	queries: {
		pages: {
			query: ListStatusPageSummaries,
			args: ({ props }: { readonly props: ListProps }) => ({ orgId: props.context.orgId }),
			onChange: () => ListMessage.ChangedPages(),
		},
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }: { readonly props: ListProps }) =>
				props.context.requiresSession ? { orgId: props.context.orgId } : undefined,
		},
	},
})

type H = Html.H<ListMessage>
type Queries = Parameters<Parameters<typeof ListDef.view>[0]>[0]["queries"]

/** The viewer's grants: every permission without Clerk, else the session's once it answers. */
const grantsOf = (requiresSession: boolean, grants: Queries["grants"]): ReadonlyArray<Policy.Permission> =>
	!requiresSession ? Policy.allPermissions : AsyncResult.isSuccess(grants) ? (grants.value ?? []) : []

const pagesOf = (pages: Queries["pages"]): ReadonlyArray<StatusPageSummary> =>
	AsyncResult.isSuccess(pages) ? pages.value : []

const summaryOf = (pages: Queries["pages"], pageId: StatusPageId) =>
	Arr.findFirst(pagesOf(pages), (summary) => summary.page.id === pageId)

/** The builder link; a disabled button for a viewer who may not edit status pages. */
const NewPageButton = (h: H, grants: ReadonlyArray<Policy.Permission>, label: string) =>
	GatedControl(h, { grants }, "status_pages:edit", (isDisabled) => {
		const children = [Icon(h, "PlusIcon"), label]
		return isDisabled
			? Button(h, { size: "sm", isDisabled }, children)
			: LinkButton(h, { size: "sm", href: newStatusPageHref() }, children)
	})

const EXAMPLE_POINTS = [
	"Components follow your uptime monitors, with daily uptime bars.",
	"You post incidents and planned maintenance; visitors can subscribe.",
	"Served apart from Maple, so it stays up when Maple does not.",
] as const

/** No page yet: what a status page is, the docs and the builder. */
const EmptyOnramp = (h: H, grants: ReadonlyArray<Policy.Permission>) =>
	Empty(h, emptyFrameClass("dashed")).children(
		EmptyHeader(h, "max-w-lg").children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "WindowChartLineIcon", { size: 18 })),
			EmptyTitle(h).children("No status pages yet"),
			EmptyDescription(h).children(
				"A status page tells your customers whether your product works: a hosted page with your components' current status and uptime, open incidents and planned maintenance.",
			),
		),
		EmptyContent(h, "max-w-lg gap-6").children(
			VStack(h, { gap: "2", as: "ul", className: "text-left" }).children(
				Arr.map(EXAMPLE_POINTS, (point) =>
					HStack(h, { gap: "2", align: "start", as: "li" }).children(
						Icon(h, "CheckIcon", { size: 14, className: "mt-0.5 shrink-0 text-severity-info" }),
						Typography(h, { size: "sm", tone: "muted" }).children(point),
					),
				),
			),
			EmptyActions(h).children(
				NewPageButton(h, grants, "Create a status page"),
				PageDocsLink(h, "statusPages", "How status pages work"),
			),
		),
	)

const DeleteDialog = (h: H, model: ListModel, pages: Queries["pages"]) => {
	const page = Option.map(
		Option.flatMap(Option.fromNullishOr(model.deletingPageId), (id) => summaryOf(pages, id)),
		(row) => row.page,
	)
	return ConfirmDialog(h, {
		id: DELETE_DIALOG_ID,
		open: model.deletingPageId !== null,
		onClose: ListMessage.RequestedCloseDeleteDialog(),
		title: `Delete ${Option.match(page, { onNone: () => "this status page", onSome: (p) => p.name })}?`,
		description: `${Option.match(page, { onNone: () => "The page", onSome: (p) => Option.getOrElse(publicAddressOf(model.orgKey, p.slug), () => p.name) })} goes offline and its components and incidents are deleted. This cannot be undone.`,
		confirmLabel: "Delete status page",
		isPending: model.isDeleting,
		onConfirm: ListMessage.ClickedConfirmDelete(),
	})
}

const navigate = (url: string) => Navigate.make({ url, isReplace: false })

const listImpl = {
	update: {
		ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
		ComputedOrgKey: ($, { orgKey }) => $.evolve({ orgKey: Option.some(orgKey) }),
		ChangedPages: ($) => $.run(ReadListClock.make({})),
		ClickedRetry: ($) => $.run(RetryStatusPages.make({})),
		PickedRowAction: ($, { pageId, value }) =>
			Option.match(summaryOf($.queries.pages, pageId), {
				onNone: () => $.model,
				onSome: (summary) => {
					switch (value) {
						case OPEN_PUBLIC_VALUE: {
							const page = summary.page
							const link = publicPageLink(
								page,
								publicUrlOf(STATUS_PAGE_BASE_URL, $.model.orgKey, page.slug),
							)
							return link._tag === "Open"
								? $.run(OpenPageInNewTab.make({ url: link.url }))
								: $.model
						}
						case OPEN_PREVIEW_VALUE:
							return $.run(navigate(statusPageViewHref(pageId)))
						case "edit":
							return $.run(navigate(statusPageHref(pageId)))
						case "delete":
							return Policy.can(
								grantsOf($.props.context.requiresSession, $.queries.grants),
								"status_pages:edit",
							)
								? $.evolve({ deletingPageId: pageId })
								: $.model
						default:
							return $.model
					}
				},
			}),
		ClickedConfirmDelete: ($) =>
			$.model.deletingPageId === null ||
			$.model.isDeleting ||
			!Policy.can(grantsOf($.props.context.requiresSession, $.queries.grants), "status_pages:edit")
				? $.model
				: $.evolve({ isDeleting: true }).run(
						DeleteListedPage.make({ pageId: $.model.deletingPageId }),
					),
		// A delete in flight keeps the dialog open: only its outcome closes it.
		RequestedCloseDeleteDialog: ($) =>
			$.model.isDeleting ? $.model : $.evolve({ deletingPageId: null }),
		// The delete's `invalidates` reads the list again.
		SucceededDeletePage: ($) =>
			$.evolve({ isDeleting: false, deletingPageId: null }).run(
				ShowToast.make({ type: "success", title: "Status page deleted", description: "" }),
			),
		FailedDeletePage: ($, { failure }) =>
			$.evolve({ isDeleting: false }).run(
				ShowToast.make({
					type: "error",
					title: "Couldn't delete the status page",
					description: failure.message,
				}),
			),
	},
	subscriptions: () => [reportBreadcrumbs([{ label: "Status pages", isPageHeading: true }])],
	view: (h, model) => {
		const grants = grantsOf(h.props.context.requiresSession, h.queries.grants)
		const pages = h.queries.pages
		const hasPages = AsyncResult.isSuccess(pages) && pages.value.length > 0
		const failed = (failure: LoadFailure) =>
			ErrorState(h, {
				failure,
				title: "Couldn't load status pages",
				onRetry: ListMessage.ClickedRetry(),
				className: "py-12",
			})
		const inputs = { nowMs: model.nowMs ?? 0, timeZone: h.props.context.timeZone, orgKey: model.orgKey }
		const isEditable = Policy.can(grants, "status_pages:edit")
		return DashboardPage(
			h,
			{
				title: "Status pages",
				description: "Status pages, public or members only, that show which services are up.",
				actions: hasPages ? NewPageButton(h, grants, "New status page") : undefined,
			},
			[
				AsyncResult.matchWithError(pages, {
					onInitial: () =>
						VStack(h, { gap: "4" }).children(
							Skeleton(h, { className: "h-9 w-1/3" }),
							Skeleton(h, { className: "h-64 w-full" }),
						),
					onError: failed,
					onDefect: (defect) => failed(toLoadFailure(defect)),
					onSuccess: ({ value }) =>
						value.length === 0
							? EmptyOnramp(h, grants)
							: VStack(h, { gap: "4" }).children(
									Arr.map(value, (summary) => PageCard(h, summary, inputs, isEditable)),
								),
				}),
				DeleteDialog(h, model, pages),
			],
		)
	},
} satisfies Omit<Parameters<typeof ListDef.make>[0], "init">

/** On entry: the clock and the org's address key; the pages and grants are queries. */
const entry = (props: ListProps, seed: Partial<ListModel>) => ({
	model: { ...LIST_INITIAL, ...seed },
	commands: [ReadListClock.make({}), ComputeListOrgKey.make({ orgId: props.context.orgId })],
})

export const ListPageNoDeps = ListDef.make({
	...listImpl,
	init: ($) => {
		const { model, commands } = entry($.props, {})
		return $.set(model).run(...commands)
	},
})

/** The page entered with its Model already moved (a dialog open, a fixed clock), for parity tests and the lab. */
export const seededListPage = (seed: Partial<ListModel>) =>
	ListDef.make({ ...listImpl, init: ($) => $.set({ ...LIST_INITIAL, ...seed }) })

export const ListPage = ListPageNoDeps.pipe(
	Component.provide([
		ListStatusPageSummaries.layer,
		ReadSessionGrants.layer,
		RetryStatusPages.layer,
		DeleteListedPage.layer,
		OpenPageInNewTab.layer,
		...appRequestsLayer,
	]),
)
