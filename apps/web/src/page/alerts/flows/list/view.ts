import type { V2AlertFlow, V2AlertFlowRun } from "@maple/domain/http/v2"
import { cardLink } from "@maple/views/ui/card-button"
import { badge } from "@maple/views/ui/display"
import { errorState } from "@maple/views/ui/error-state"
import { grid } from "@maple/views/ui/grid"
import { linkButton } from "@maple/views/ui/button"
import { icon } from "@maple/views/ui/icon"
import { skeleton } from "@maple/views/ui/skeleton"
import { hstack, vstack } from "@maple/views/ui/stack"
import { statusDot } from "@maple/views/ui/status-dot"
import {
	numericTableCell,
	rowNameLink,
	table,
	tableBody,
	tableCell,
	tableHead,
	tableHeader,
	tableRow,
	truncatedTableCell,
} from "@maple/views/ui/table"
import { timestamp } from "@maple/views/ui/timestamp"
import { typography } from "@maple/views/ui/typography"
import { Array as Arr } from "effect"
import { Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import type { PageViewInputs } from "../../../contract"
import { dashboardPage } from "../../../kit/dashboard-page"
import { listEmpty } from "../../../kit/list-empty"
import { flowHref, newFlowHref } from "../shared/data"
import { FLOW_TEMPLATES } from "../shared/templates"
import { Message, type Model } from "./model"

type H = HtmlBuilder<Message>

const RUN_TONE = {
	running: "live",
	incident_open: "crit",
	completed: "ok",
	suppressed: "neutral",
	cancelled: "neutral",
	failed: "crit",
} as const satisfies Record<V2AlertFlowRun["status"], "live" | "crit" | "ok" | "neutral">

const RUN_LABEL = {
	running: "Running",
	incident_open: "Incident open",
	completed: "Completed",
	suppressed: "Suppressed",
	cancelled: "Cancelled",
	failed: "Failed",
} as const satisfies Record<V2AlertFlowRun["status"], string>

const lastRunCell = (h: H, run: V2AlertFlowRun | null | undefined): Html =>
	tableCell(h, [
		run === undefined
			? skeleton(h, "h-3 w-20")
			: run === null
				? typography(h, { size: "xs", tone: "subtle" }, ["Never run"])
				: hstack(h, { gap: "1.5" }, [
						statusDot(h, { tone: RUN_TONE[run.status] }),
						typography(h, { size: "xs", tone: "muted" }, [RUN_LABEL[run.status]]),
					]),
	])

const flowRow = (h: H, model: Model, flow: V2AlertFlow, timeZone: string): Html =>
	tableRow(
		h,
		[
			truncatedTableCell(h, [
				rowNameLink(h, { href: flowHref(flow.id), name: flow.name, isMuted: !flow.enabled }),
			]),
			numericTableCell(h, [String(flow.graph.nodes.length)]),
			tableCell(h, [
				flow.mode === "live"
					? badge(h, { variant: "ok", size: "sm" }, ["Live"])
					: badge(h, { variant: "warn", size: "sm" }, ["Shadow"]),
			]),
			tableCell(h, [
				typography(h, { size: "xs", tone: flow.enabled ? "foreground" : "subtle" }, [
					flow.enabled ? "On" : "Off",
				]),
			]),
			lastRunCell(h, model.lastRuns[flow.id]),
			tableCell(h, [timestamp(h, { value: flow.updated_at, timeZone })]),
		],
		"relative hover:bg-surface-sunken active:bg-surface-sunken",
		[h.Key(flow.id)],
	)

const flowsTable = (h: H, model: Model, flows: ReadonlyArray<V2AlertFlow>, timeZone: string): Html =>
	table(h, { ariaLabel: "Alert flows" }, [
		tableHeader(h, [
			tableRow(h, [
				tableHead(h, ["Name"]),
				tableHead(h, ["Steps"], "text-right"),
				tableHead(h, ["Mode"]),
				tableHead(h, ["Enabled"]),
				tableHead(h, ["Last run"]),
				tableHead(h, ["Updated"]),
			]),
		]),
		tableBody(
			h,
			Arr.map(flows, (flow) => flowRow(h, model, flow, timeZone)),
		),
	])

/** The four starting graphs, each opening the editor with its signals left to pick. */
export const templateCards = <M>(h: HtmlBuilder<M>): Html =>
	grid(
		h,
		{ cols: 1, sm: 2, gap: "3", attributes: [h.AriaLabel("Flow templates")] },
		Arr.map(FLOW_TEMPLATES, (template) =>
			cardLink(h, { href: newFlowHref({ template: template.id }), className: "p-4" }, [
				vstack(h, { gap: "1" }, [
					typography(h, { size: "sm", weight: "medium" }, [template.name]),
					typography(h, { size: "xs", tone: "muted", as: "p" }, [template.description]),
				]),
			]),
		),
	)

const emptyState = (h: H): Html =>
	listEmpty(h, {
		icon: "SitemapIcon",
		title: "No alert flows yet",
		description: [
			"A flow decides what happens after rules breach: correlate signals, skip deploys, wait and recheck, investigate, then notify or page. Simple alerts stay rules.",
		],
		content: [templateCards(h)],
		actions: [
			linkButton(h, { href: newFlowHref(), variant: "outline", size: "sm" }, [
				icon(h, "PlusIcon"),
				"New flow",
			]),
		],
	})

export const view = Submodel.defineView<Model, Message, PageViewInputs>((model, inputs, h) => {
	const flows = model.flows
	const hasRows = flows !== null && flows.length > 0
	return dashboardPage(
		h,
		{
			title: "Flows",
			description: "Multi-step alerts: what happens after a rule breaches, wired as a graph.",
			gap: "lg",
			actions: hasRows
				? linkButton(h, { href: newFlowHref(), size: "sm" }, [icon(h, "PlusIcon"), "New flow"])
				: undefined,
		},
		[
			model.failure !== null
				? errorState(h, {
						failure: model.failure,
						title: "Couldn't load alert flows",
						onRetry: Message.ClickedRetry(),
					})
				: flows === null
					? skeleton(h, "h-40 w-full")
					: flows.length === 0
						? emptyState(h)
						: flowsTable(h, model, flows, inputs.context.timeZone),
		],
	)
})
