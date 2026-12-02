// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** A card's components with their daily uptime (Effect UI), as `list/view`'s components table. */
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Panel } from "@maple/views/kit/Panel"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { formatDaysUptime } from "../../../../page/kit/uptime/derive"
import { monitorHref } from "../../../../page/kit/uptime/commands"
import {
	COMPONENT_STATUS_LABEL,
	COMPONENT_STATUS_TONE,
	SUMMARY_UPTIME_DAYS,
	type StatusPageSummary,
	type SummaryComponent,
} from "../../../../page/status-pages/shared/derive"
import { UptimeDaysStrip } from "../../../kit/UptimeParts"
import { statusPageHref } from "../api"
import type { ListMessage } from "./messages"
import { CardHeader, type CardInputs, StatusStrip } from "./view-card"

type H = Html.H<ListMessage>

// Below 640px of card (a phone) the 90-day strip takes a line of its own under the name, uptime and
// status, instead of the table scrolling sideways.
const COMPONENT_GRID =
	"grid grid-flow-row-dense grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-5 gap-y-1.5 @min-[640px]/components:grid-cols-[minmax(140px,1fr)_minmax(180px,2.4fr)_72px_120px]"
const COMPONENT_STRIP = "col-span-3 @min-[640px]/components:col-span-1"

type Group = Readonly<{ group: string | null; components: ReadonlyArray<SummaryComponent> }>

/** Components under their group headings, in page order; a group shows where it first appears. */
const groupsOf = (components: ReadonlyArray<SummaryComponent>): ReadonlyArray<Group> =>
	Arr.reduce(components, [] as ReadonlyArray<Group>, (groups, component) =>
		Arr.some(groups, (entry) => entry.group === component.group)
			? Arr.map(groups, (entry) =>
					entry.group === component.group
						? { ...entry, components: [...entry.components, component] }
						: entry,
				)
			: [...groups, { group: component.group, components: [component] }],
	)

/** A monitored component's row opens its uptime monitor and checks. */
const ComponentRow = (h: H, component: SummaryComponent) => {
	const uptime = formatDaysUptime(component.days)
	return SelectableRow(h, {
		isSelected: false,
		href: component.monitorId === null ? undefined : monitorHref(component.monitorId),
		className: cn(
			COMPONENT_GRID,
			"px-4 py-2",
			component.monitorId !== null && "hover:bg-surface-sunken active:bg-surface-sunken",
		),
	})
		.key(component.id)
		.children(
			HStack(h, { gap: "2", align: "center", className: "min-w-0" }).children(
				StatusDot(h, { tone: COMPONENT_STATUS_TONE[component.status] }),
				Typography(h, { size: "sm", truncate: true }).children(component.name),
			),
			h.div.class(cn("min-w-0", COMPONENT_STRIP)).children(
				component.days.length === 0
					? Typography(h, { size: "xs", tone: "muted" }).children(
							component.monitored ? "Uptime hidden on the page" : "No monitor: set by hand",
						)
					: UptimeDaysStrip(h, {
							days: component.days,
							label: `${component.name}: ${uptime ?? "no checks"} over the last ${SUMMARY_UPTIME_DAYS} days`,
						}),
			),
			Typography(h, { size: "xs", numeric: true, tone: "muted", className: "text-right" }).children(
				uptime ?? "–",
			),
			Typography(h, {
				size: "xs",
				className: cn(
					"text-right",
					component.status === "operational" ? "text-muted-foreground" : undefined,
				),
			}).children(COMPONENT_STATUS_LABEL[component.status]),
		)
}

const ComponentsTable = (h: H, summary: StatusPageSummary) =>
	h.div.class("@container/components").children(
		h.div.class("pb-1").children(
			h.div.class(cn(COMPONENT_GRID, "px-4 pt-3 pb-1")).children(
				Eyebrow(h, {}, ["Component"]),
				HStack(h, {
					justify: "between",
					className: "hidden @min-[640px]/components:flex",
				}).children(Eyebrow(h, {}, [`${SUMMARY_UPTIME_DAYS} days ago`]), Eyebrow(h, {}, ["Today"])),
				Eyebrow(h, { className: "text-right" }, ["Uptime"]),
				Eyebrow(h, { className: "text-right" }, ["Status"]),
			),
			Arr.flatMap(groupsOf(summary.components), ({ group, components }) => [
				group !== null &&
					Typography(h, {
						size: "xs",
						weight: "medium",
						tone: "muted",
						className: "px-4 pt-3 pb-1",
					}).children(group),
				...Arr.map(components, (component) => ComponentRow(h, component)),
			]),
		),
	)

const NoComponents = (h: H, summary: StatusPageSummary) =>
	Typography(h, { size: "sm", tone: "muted", as: "p", className: "px-4 py-4" }).children(
		"Nothing on this page yet. ",
		TextLink(h, { href: statusPageHref(summary.page.id, "settings", "monitors") }).children(
			"Add components",
		),
	)

export const PageCard = (h: H, summary: StatusPageSummary, inputs: CardInputs, isEditable: boolean) =>
	Panel(h)
		.key(summary.page.id)
		.children(
			CardHeader(h, summary, inputs, isEditable),
			StatusStrip(h, summary, inputs),
			summary.components.length === 0 ? NoComponents(h, summary) : ComponentsTable(h, summary),
		)
