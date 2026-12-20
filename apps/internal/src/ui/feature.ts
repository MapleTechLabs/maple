/** The feature page: one feature's orgs in a window, and the not found and error pages. */
import { Badge } from "@maple/views/kit/Display"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Effect, Number as Num, Order, String as Str } from "effect"
import { type FeatureOrgRow, type FeatureOrgsView, WINDOWS } from "../model"
import { type H, renderDocument } from "./document"
import { AREA_LABEL, formatCount, formatDay, formatEvents, SOURCE_LABEL } from "./format"
import { Dash, Shell, Stat, StatRow, Title, WindowToggle } from "./parts"
import { Cell, DataTable, heads, NumCell, Row } from "./table"

const REPEAT_DAYS = 3

/** Most active first, then most events, then org id so the order is stable. */
const ROW_ORDER = Order.combineAll<FeatureOrgRow>([
	Order.mapInput(Order.flip(Order.Number), (row: FeatureOrgRow) => row.activeDays),
	Order.mapInput(Order.flip(Order.Number), (row: FeatureOrgRow) => row.events),
	Order.mapInput(Order.String, (row: FeatureOrgRow) => row.orgId),
])

const BackLink = (h: H, href: string) =>
	h.a
		.attrs({
			href,
			class: "inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground",
		})
		.children(h.span.attr("aria-hidden", "true").children("←"), "All features")

const OrgRow = (h: H, row: FeatureOrgRow) =>
	Row(h, row.orgId, [
		Cell(
			h,
			[h.span.attrs({ class: "font-mono text-xs", title: row.orgId }).children(row.orgId)],
			"min-w-48",
		),
		NumCell(h, [formatCount(row.activeDays)]),
		NumCell(h, [formatEvents(row.events)]),
		NumCell(h, [formatDay(row.lastSeen)], "text-muted-foreground"),
		Cell(h, [
			row.plan === null ? Dash(h) : h.span.class("text-xs text-muted-foreground").children(row.plan),
		]),
		Cell(h, [row.paying ? Badge(h, { variant: "info", size: "sm" }).children("Paying") : Dash(h)]),
	])

const OrgsTable = (h: H, rows: ReadonlyArray<FeatureOrgRow>) =>
	DataTable(h, {
		label: "Orgs using this feature",
		head: heads(h, [
			["Org", "left"],
			["Active days", "right"],
			["Events", "right"],
			["Last seen", "right"],
			["Plan", "left"],
			["Paying", "left"],
		]),
		bodies: [Arr.map(Arr.sort(rows, ROW_ORDER), (row) => OrgRow(h, row))],
	})

const NoOrgs = (h: H, window: number) =>
	h.div
		.class("flex flex-col items-center gap-1 rounded-md border border-border px-6 py-16 text-center")
		.children(
			h.p.class("font-display text-base font-semibold").children("No orgs used this"),
			h.p
				.class("max-w-sm font-prose text-sm text-muted-foreground text-balance")
				.children(
					window < Arr.lastNonEmpty(WINDOWS)
						? `Nobody outside Maple used it in the last ${window} days. Try a longer window.`
						: `Nobody outside Maple used it in the last ${window} days, the widest window.`,
				),
		)

export const renderFeaturePage = (view: FeatureOrgsView): Effect.Effect<string> => {
	const rows = view.orgs
	const repeat = Arr.length(Arr.filter(rows, (row) => row.activeDays >= REPEAT_DAYS))
	const paying = Arr.length(Arr.filter(rows, (row) => row.paying))
	const events = Arr.reduce(rows, 0, (sum, row) => Num.sum(sum, row.events))
	const path = `/feature/${encodeURIComponent(view.def.key)}`
	return renderDocument(`${view.def.label} · Feature usage`, (h) =>
		Shell(h, [
			h.header
				.class("flex flex-col gap-3")
				.children(
					BackLink(h, `/?window=${view.window}`),
					h.div
						.class("flex flex-wrap items-end justify-between gap-3")
						.children(
							h.div
								.class("flex min-w-0 flex-col gap-1")
								.children(
									Title(h, view.def.label),
									Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
										`Counts orgs that ${view.def.measures}. ${AREA_LABEL[view.def.area]}, from ${Str.toLowerCase(SOURCE_LABEL[view.def.source])}.`,
									),
								),
							WindowToggle(h, { path, current: view.window }),
						),
				),
			StatRow(h, [
				Stat(h, { label: `Orgs, ${view.window}d`, value: formatCount(Arr.length(rows)) }),
				Stat(h, { label: "Came back", value: formatCount(repeat), detail: "3+ days" }),
				Stat(h, { label: "Paying", value: formatCount(paying) }),
				Stat(h, { label: "Events", value: formatEvents(events) }),
			]),
			Arr.isReadonlyArrayNonEmpty(rows) ? OrgsTable(h, rows) : NoOrgs(h, view.window),
		]),
	)
}

const Message = (h: H, title: string, text: string) =>
	Shell(h, [
		h.div
			.class("flex flex-col items-start gap-2 py-16")
			.children(
				Title(h, title),
				h.p.class("max-w-md font-prose text-sm text-muted-foreground").children(text),
				h.a
					.attrs({ href: "/", class: "text-sm text-foreground underline underline-offset-2" })
					.children("Back to feature usage"),
			),
	])

// oxlint-disable-next-line effecttsgo/lazy-effect -- the Worker calls every page renderer the same way
export const renderNotFoundPage = (): Effect.Effect<string> =>
	renderDocument("Not found · Feature usage", (h) =>
		Message(
			h,
			"Not found",
			"There is no page here. The feature may have been renamed or removed from the catalog.",
		),
	)

export const renderErrorPage = (message: string): Effect.Effect<string> =>
	renderDocument("Error · Feature usage", (h) =>
		Message(h, "Something went wrong", `The page could not load: ${message}`),
	)
