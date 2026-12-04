// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/alerts/flows`: every alert flow in one table, or the templates to start one from. */
import type { V2AlertFlow } from "@maple/domain/http/v2"
import { Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { LinkButton } from "@maple/views/kit/Button"
import { CardLink } from "@maple/views/kit/CardButton"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import {
	NumericTableCell,
	RowNameLink,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TruncatedTableCell,
} from "@maple/views/kit/Table"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { appRequestsLayer } from "../../../../app-requests"
import type { BreadcrumbEntry } from "../../../../breadcrumb"
import { reportBreadcrumbs } from "../../../../chrome"
import { nativePageProps } from "../../../../context"
import { DashboardPage } from "../../../../kit/DashboardPage"
import { ListEmpty } from "../../../../kit/ListEmpty"
import { flowHref, newFlowHref } from "../../../../model/alerts/flows/data"
import { RUN_STATUS_DOT, RUN_STATUS_LABEL } from "../../../../model/alerts/flows/run"
import { FLOW_TEMPLATES } from "../../../../model/alerts/flows/templates"
import { ListAlertFlows, RefreshAlertFlows } from "../../../../queries/alert-flows"

export const FlowsListProps = nativePageProps({})
export type FlowsListProps = typeof FlowsListProps.Type

export const FLOWS_BREADCRUMBS: ReadonlyArray<BreadcrumbEntry> = [
	{ label: "Alerts", href: "/alerts" },
	{ label: "Flows" },
]

export const FlowsListMessage = UiSchema.TaggedEnum({ ClickedRetry: {} })
export type FlowsListMessage = typeof FlowsListMessage.Type
const Msg = FlowsListMessage

const FlowsListDef = Html.component({
	name: "AlertFlowsListPage",
	props: FlowsListProps,
	model: Schema.Struct({}),
	message: Msg,
	queries: {
		flows: { query: ListAlertFlows, args: ({ props }) => ({ orgId: props.context.orgId }) },
	},
})

type H = Html.H<FlowsListMessage>

const LastRunCell = (h: H, run: V2AlertFlow["last_run"]) =>
	TableCell(h).children(
		run === null
			? Typography(h, { size: "xs", tone: "subtle" }).children("Never run")
			: HStack(h, { gap: "1.5" }).children(
					StatusDot(h, { tone: RUN_STATUS_DOT[run.status] }),
					Typography(h, { size: "xs", tone: "muted" }).children(RUN_STATUS_LABEL[run.status]),
				),
	)

const FlowRow = (h: H, flow: V2AlertFlow, timeZone: string) =>
	TableRow(h, "relative hover:bg-surface-sunken active:bg-surface-sunken")
		.key(flow.id)
		.children(
			TruncatedTableCell(h).children(
				RowNameLink(h, { href: flowHref(flow.id), name: flow.name, isMuted: !flow.enabled }),
			),
			NumericTableCell(h).children(String(flow.graph.nodes.length)),
			TableCell(h).children(
				flow.mode === "live"
					? Badge(h, { variant: "ok", size: "sm" }).children("Live")
					: Badge(h, { variant: "warn", size: "sm" }).children("Shadow"),
			),
			TableCell(h).children(
				Typography(h, { size: "xs", tone: flow.enabled ? "foreground" : "subtle" }).children(
					flow.enabled ? "On" : "Off",
				),
			),
			LastRunCell(h, flow.last_run),
			TableCell(h).children(Timestamp(h, { value: flow.updated_at, timeZone })),
		)

const FlowsTable = (h: H, flows: ReadonlyArray<V2AlertFlow>, timeZone: string) =>
	Table(h, { ariaLabel: "Alert flows" }).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, ["Name"]),
				TableHead(h, ["Steps"], "text-right"),
				TableHead(h, ["Mode"]),
				TableHead(h, ["Enabled"]),
				TableHead(h, ["Last run"]),
				TableHead(h, ["Updated"]),
			),
		),
		TableBody(h).children(Arr.map(flows, (flow) => FlowRow(h, flow, timeZone))),
	)

/** The four starting graphs, each opening the editor with its signals left to pick. */
export const TemplateCards = <M>(h: Html.H<M>) =>
	Grid(h, { cols: 1, sm: 2, gap: "3" })
		.attr("aria-label", "Flow templates")
		.children(
			Arr.map(FLOW_TEMPLATES, (template) =>
				CardLink(h, { href: newFlowHref({ template: template.id }), className: "p-4" })
					.key(template.id)
					.children(
						VStack(h, { gap: "1" }).children(
							Typography(h, { size: "sm", weight: "medium" }).children(template.name),
							Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
								template.description,
							),
						),
					),
			),
		)

const NewFlowLink = (h: H, variant: "default" | "outline") =>
	LinkButton(h, { href: newFlowHref(), variant, size: "sm" }, [Icon(h, "PlusIcon"), "New flow"])

const EmptyFlows = (h: H) =>
	ListEmpty(h, {
		icon: "SitemapIcon",
		title: "No alert flows yet",
		description: [
			"A flow decides what happens after rules breach: correlate signals, skip deploys, wait and recheck, investigate, then notify or page. Simple alerts stay rules.",
		],
		content: [TemplateCards(h)],
		actions: [NewFlowLink(h, "outline")],
	})

const HEADER = {
	title: "Flows",
	description: "Multi-step alerts: what happens after a rule breaches, wired as a graph.",
	gap: "lg",
} as const

/** The page's subscriptions and view; tests and the lab make it again over fixture layers. */
export const FlowsListPageNoDeps = FlowsListDef.make({
	init: ($) => $.set({}),
	update: {
		ClickedRetry: ($) => $.run(RefreshAlertFlows.make({})),
	},
	subscriptions: () => [reportBreadcrumbs(FLOWS_BREADCRUMBS)],
	view: (h) => {
		const timeZone = h.props.context.timeZone
		const failed = (failure: LoadFailure) =>
			DashboardPage(h, HEADER, [
				ErrorState(h, { failure, title: "Couldn't load alert flows", onRetry: Msg.ClickedRetry() }),
			])
		return AsyncResult.matchWithError(h.queries.flows, {
			onInitial: () => DashboardPage(h, HEADER, [Skeleton(h, { className: "h-40 w-full" })]),
			onError: failed,
			onDefect: (defect) => failed(toLoadFailure(defect)),
			onSuccess: ({ value: flows }) =>
				flows.length === 0
					? DashboardPage(h, HEADER, [EmptyFlows(h)])
					: DashboardPage(h, { ...HEADER, actions: NewFlowLink(h, "default") }, [
							FlowsTable(h, flows, timeZone),
						]),
		})
	},
})

export const FlowsListPage = FlowsListPageNoDeps.pipe(
	Component.provide([ListAlertFlows.layer, RefreshAlertFlows.layer, ...appRequestsLayer]),
)
