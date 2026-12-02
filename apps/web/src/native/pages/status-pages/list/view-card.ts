// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** One status page's card on the list (Effect UI): header, status strip and components, as `list/view`. */
import type { StatusPageComponentStatus, StatusPageVisibility } from "@maple/domain"
import type { V2StatusPageIncident } from "@maple/domain/http/v2"
import { isStatusPageImageSource } from "@maple/domain/status-page"
import type { Html } from "@effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { ROW_LINK_LIFT } from "@maple/views/ui/table.helpers"
import { stripClass } from "@maple/views/ui/rule.helpers"
import { Badge } from "@maple/views/kit/Display"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { RowLink } from "@maple/views/kit/Table"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Option } from "effect"
import { COMPONENT_STATUS_TONE, type StatusPageSummary } from "../../../../page/status-pages/shared/derive"
import { RelativeTime } from "../../../kit/RelativeTime"
import { StatusBadge } from "../../../kit/StatusBadge"
import { publicAddress, publicPageLink, publicUrlOf, STATUS_PAGE_BASE_URL, statusPageHref } from "../api"
import { WindowLine } from "../marks"
import { openMenuEntries } from "../open-page"
import { ListMessage } from "./messages"

type H = Html.H<ListMessage>
export type CardInputs = Readonly<{ nowMs: number; timeZone: string; orgKey: Option.Option<string> }>

/** The id of a row's "..." menu, and the parts it derives. */
export const rowMenuId = (pageId: string): string => `status-pages-row-menu-${pageId}`

/** Who can read each page, at a glance. */
const VISIBILITY_BADGE = {
	public: { label: "Public", variant: "ok" },
	password: { label: "Password", variant: "warn" },
	internal: { label: "Internal", variant: "done" },
} as const satisfies Record<StatusPageVisibility, { label: string; variant: "ok" | "warn" | "done" }>

const LastPublished = (h: H, summary: StatusPageSummary, inputs: CardInputs) => {
	const page = summary.page
	if (page.draft) return StatusBadge(h, "draft")
	if (page.last_publish_error !== null)
		return Typography(h, { size: "xs", tone: "destructive" })
			.attr("title", page.last_publish_error)
			.children("Publish failed")
	if (page.published_at === null)
		return Typography(h, { size: "xs", tone: "muted" }).children("Not published")
	return Typography(h, { size: "xs", tone: "muted", as: "span" }).children(
		"Published ",
		RelativeTime(h, { value: page.published_at, nowMs: inputs.nowMs, timeZone: inputs.timeZone }),
	)
}

/** Open public page and Open dev preview for everyone; Edit and Delete for those who may change the page. */
const pageMenuEntries = (
	summary: StatusPageSummary,
	orgKey: Option.Option<string>,
	isEditable: boolean,
): ReadonlyArray<MenuEntry<ListMessage>> => {
	const page = summary.page
	const open = openMenuEntries<ListMessage>(
		publicPageLink(page, publicUrlOf(STATUS_PAGE_BASE_URL, orgKey, page.slug)),
	)
	if (!isEditable) return open
	return [
		...open,
		{ _tag: "Separator" },
		{ _tag: "Item", value: "edit", label: "Edit", icon: "PencilIcon" },
		{ _tag: "Separator" },
		{ _tag: "Item", value: "delete", label: "Delete", icon: "TrashIcon", variant: "destructive" },
	]
}

const PageMenu = (h: H, summary: StatusPageSummary, orgKey: Option.Option<string>, isEditable: boolean) =>
	RowActionsMenu(h, {
		key: summary.page.id,
		id: rowMenuId(summary.page.id),
		entries: pageMenuEntries(summary, orgKey, isEditable),
		label: `Actions for ${summary.page.name}`,
		onEmit: (event) =>
			event._tag === "SelectedItem"
				? ListMessage.PickedRowAction({ pageId: summary.page.id, value: event.value })
				: undefined,
	})

/** The page's favicon beside its name, when it has one the page would render. */
const PageIcon = (h: H, favicon: string | null) =>
	favicon !== null &&
	isStatusPageImageSource(favicon) &&
	h.img.attrs({ src: favicon, alt: "", class: "size-4 shrink-0 rounded-2xs object-contain" })

/** The address visitors open, a link while the page is served; an internal page has none. */
const PageAddress = (h: H, summary: StatusPageSummary, orgKey: Option.Option<string>) => {
	const page = summary.page
	if (page.visibility === "internal")
		return Typography(h, { size: "xs", tone: "muted", truncate: true }).children("Members only, in Maple")
	if (Option.isNone(orgKey))
		// A blank line of the same height until the org key lands, so the row does not shift.
		return Typography(h, { size: "xs", mono: true, truncate: true }).children(" ")
	const text = publicAddress(orgKey.value, page.slug)
	const link = publicPageLink(page, publicUrlOf(STATUS_PAGE_BASE_URL, orgKey, page.slug))
	const address = Typography(h, { size: "xs", mono: true, truncate: true, as: "span" }).children(text)
	return link._tag === "Open"
		? TextLink(h, { href: link.url, tone: "muted", className: cn("min-w-0", ROW_LINK_LIFT) })
				.attrs({ target: "_blank", rel: "noopener" })
				.children(address)
		: Typography(h, { size: "xs", tone: "muted", mono: true, truncate: true })
				.attr("title", link.reason)
				.children(text)
}

export const CardHeader = (h: H, summary: StatusPageSummary, inputs: CardInputs, isEditable: boolean) => {
	const page = summary.page
	const visibility = VISIBILITY_BADGE[page.visibility]
	return HStack(h, {
		gap: "4",
		align: "start",
		justify: "between",
		className: stripClass(
			"header",
			// Tinted while either header link is hovered, not the address or the menu above them.
			"relative has-[[data-header-link]:hover]:bg-surface-sunken has-[[data-header-link]:active]:bg-surface-sunken",
		),
	}).children(
		VStack(h, { gap: "1", className: "min-w-0" }).children(
			// The whole header opens the editor (an overlay link), but only the icon and title
			// react to the pointer; the overlay stays out of the accessibility tree and tab order.
			RowLink(h, { href: statusPageHref(page.id) }).attrs({
				"data-header-link": "",
				"aria-hidden": "true",
				tabindex: "-1",
			}),
			Heading(h, { level: 2, variant: "section", className: "min-w-0" }).children(
				TextLink(h, {
					href: statusPageHref(page.id),
					tone: "inherit",
					className: cn("max-w-full gap-2", ROW_LINK_LIFT),
				})
					.attr("data-header-link", "")
					.children(
						PageIcon(h, page.favicon_url),
						Typography(h, { truncate: true, as: "span" }).children(page.name),
					),
			),
			PageAddress(h, summary, inputs.orgKey),
		),
		HStack(h, { gap: "3", align: "center", className: "shrink-0" }).children(
			Badge(h, { variant: visibility.variant, size: "xs" }).children(visibility.label),
			LastPublished(h, summary, inputs),
			h.div.class(ROW_LINK_LIFT).children(PageMenu(h, summary, inputs.orgKey, isEditable)),
		),
	)
}

/** The banner a visitor reads first, worded for the whole page. */
const OVERALL_LABEL = {
	operational: "All systems operational",
	degraded: "Degraded performance",
	partial_outage: "Partial outage",
	major_outage: "Major outage",
	maintenance: "Under maintenance",
} as const satisfies Record<StatusPageComponentStatus, string>

const DraftMark = (h: H, incident: V2StatusPageIncident) =>
	!incident.published && StatusBadge(h, "draft", { size: "xs" })

const IncidentsLine = (h: H, summary: StatusPageSummary) => {
	const [first, ...rest] = summary.openIncidents
	if (first === undefined) return null
	return HStack(h, { gap: "2", align: "center", className: "min-w-0" }).children(
		Icon(h, "CircleWarningIcon", { size: 14, className: "shrink-0 text-severity-warn" }),
		TextLink(h, {
			href: statusPageHref(summary.page.id, "incidents"),
			tone: "inherit",
			className: "min-w-0",
		}).children(Typography(h, { size: "sm", truncate: true }).children(first.title)),
		DraftMark(h, first),
		rest.length > 0 &&
			Typography(h, { size: "xs", tone: "muted" }).children(
				`+${countLabel(rest.length, "more incident")}`,
			),
	)
}

const MaintenanceLine = (h: H, summary: StatusPageSummary, inputs: CardInputs) => {
	const maintenance = summary.maintenance
	if (maintenance === null) return null
	const window = WindowLine(h, maintenance, inputs.timeZone)
	return HStack(h, { gap: "2", align: "center", className: "min-w-0" }).children(
		Icon(h, "CalendarIcon", { size: 14, className: "shrink-0 text-severity-info" }),
		Typography(h, { size: "xs", tone: "muted", className: "shrink-0" }).children(
			maintenance.status === "in_progress" ? "Maintenance now" : "Next maintenance",
		),
		TextLink(h, {
			href: statusPageHref(summary.page.id, "maintenance"),
			tone: "inherit",
			className: "min-w-0",
		}).children(Typography(h, { size: "sm", truncate: true }).children(maintenance.title)),
		window !== null && Typography(h, { size: "xs", tone: "muted", as: "span" }).children(window),
		DraftMark(h, maintenance),
	)
}

export const StatusStrip = (h: H, summary: StatusPageSummary, inputs: CardInputs) => {
	const tone = summary.components.length === 0 ? "neutral" : COMPONENT_STATUS_TONE[summary.overall]
	return HStack(h, {
		gap: "6",
		align: "center",
		wrap: true,
		className: stripClass("bar", "gap-y-2 px-4"),
	}).children(
		HStack(h, { gap: "2", align: "center", className: "shrink-0" }).children(
			StatusDot(h, { tone, size: "lg" }),
			Typography(h, { size: "sm", weight: "medium" }).children(
				summary.components.length === 0 ? "No components yet" : OVERALL_LABEL[summary.overall],
			),
		),
		IncidentsLine(h, summary),
		MaintenanceLine(h, summary, inputs),
	)
}
