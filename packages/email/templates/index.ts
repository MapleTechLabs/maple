// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The three emails. Each is a page, with `[[token]]` values and `[[#slot]]`
 * holes, plus the fragments the runtime splices into those holes. Fragment
 * names are what `src/*.ts` looks up in the generated `FRAGMENTS`.
 */
import * as C from "./components"
import { cellsSlot, type Child, type H, rowsSlot, type Unit } from "./render"

export interface Template {
	/** Generated module under `src/generated/`. */
	readonly output: string
	readonly page: (h: H) => ReadonlyArray<Child>
	readonly fragments: Readonly<Record<string, Unit>>
}

/** A fragment that is one element; a run of sibling blocks is a {@link Unit} as it is. */
const one =
	(view: (h: H) => Child): Unit =>
	(h) => [view(h)]

const weeklyDigest: Template = {
	output: "weekly-digest.ts",
	page: (h) =>
		C.shell(h, [
			C.header(h, "[[orgName]]", ["Weekly digest · [[dateStart]] – [[dateEnd]][[#scopeLine]]"]),
			C.divider(h),
			"[[#statusBanner]]",
			"[[#sparklineSection]]",
			C.summaryGrid(h),
			"[[#breakdownSections]]",
			"[[#servicesSection]]",
			"[[#errorsSection]]",
			C.section(h, "px-6 pt-5", [
				C.sectionLabel(h, ["[[ingestionHeading]]"], "mb-3"),
				h.table
					.class("w-full border-collapse")
					.children(h.tbody(h.tr(cellsSlot(h, "ingestionCells")))),
			]),
			C.section(h, "px-6 pb-2 pt-6", [C.cta(h, "[[dashboardUrl]]", "Open dashboard →")]),
			C.digestFooter(h, "You subscribed to weekly digests."),
		]),
	fragments: {
		affectedServices: one(C.affectedServices),
		breakdownRow: one(C.breakdownRow),
		breakdownTable: one(C.breakdownTable),
		barErr: one(C.barErr),
		barOk: one(C.barOk),
		biggestMover: one(C.biggestMover),
		deltaPill: one(C.deltaPill),
		envGroupHeader: one(C.envGroupHeader),
		errorRow: one(C.errorRow),
		errorsSection: one(C.errorsSection),
		ingestionCell: one(C.ingestionCell),
		ingestionDelta: one(C.ingestionDelta),
		newBadge: one(C.newBadge),
		scopeChip: one(C.scopeChip),
		poweredBy: C.poweredBy,
		scopeLine: one(C.scopeLine),
		serviceRequestsDelta: one(C.serviceDelta),
		serviceRow: one(C.serviceRow),
		servicesSection: one(C.servicesSection),
		sparkBar: one(C.sparkBar),
		sparkLabel: one(C.sparkLabel),
		sparklineSection: one(C.sparklineSection),
		statusBanner: one(C.statusBanner),
		summaryCard: one(C.summaryCard),
	},
}

const webAnalyticsDigest: Template = {
	output: "web-analytics-digest.ts",
	page: (h) =>
		C.shell(h, [
			C.header(h, "[[orgName]]", ["Web analytics · [[dateStart]] – [[dateEnd]]"]),
			C.divider(h),
			"[[#highlightBanner]]",
			C.summaryGrid(h),
			"[[#pagesSection]]",
			"[[#sourcesSection]]",
			"[[#aiSection]]",
			C.section(h, "px-6 pb-2 pt-6", [C.cta(h, "[[analyticsUrl]]", "Open web analytics →")]),
			C.digestFooter(h, "You get this because your team uses Maple web analytics."),
		]),
	fragments: {
		aiColumn: one(C.aiColumn),
		aiSection: C.aiSection,
		biggestMover: one(C.biggestMover),
		compactRow: one(C.compactRow),
		deltaPill: one(C.deltaPill),
		highlightBanner: one(C.statusBanner),
		poweredBy: C.poweredBy,
		quietLine: one(C.quietLine),
		rankRow: one(C.rankRow),
		rankTable: one(C.rankTable),
		rowIcon: one(C.rowIcon),
		sectionHead: C.sectionHead,
		statCard: one(C.statCard),
	},
}

const alertNotification: Template = {
	output: "alert-notification.ts",
	page: (h) =>
		C.shell(h, [
			C.header(h, "[[brandName]] Alerts", ["Alert notification"]),
			C.divider(h, "[[accentColor]]"),
			C.section(h, "px-5 pt-5", [
				h.div
					.attr(
						"style",
						"border-left:3px solid [[accentColor]];background-color:#262320;border-top-right-radius:8px;border-bottom-right-radius:8px;padding:14px 16px",
					)
					.children(
						h.span
							.attr(
								"style",
								"display:inline-block;background-color:[[accentColor]];color:#ffffff;border-radius:5px;padding:3px 8px;font-size:10px;font-weight:700;letter-spacing:0.12em;text-transform:uppercase",
							)
							.children("[[eventLabel]]"),
						h.p
							.class(
								"m-0 mt-2.5 font-mono text-[15px] font-semibold leading-snug text-maple-fg",
							)
							.children("[[eventEmoji]] [[ruleName]]"),
						h.p
							.class("m-0 mt-1 font-mono text-[12px] leading-snug text-maple-fg-muted")
							.children("[[observedSummary]]"),
					),
			]),
			C.section(h, "px-6 pt-5", [
				C.panel(h, [
					h.table.class("w-full border-collapse").children(h.tbody(rowsSlot(h, "detailRows"))),
				]),
			]),
			C.section(h, "px-6 pb-2 pt-6", [C.cta(h, "[[linkUrl]]", "Open in [[brandName]] →")]),
			C.footer(h, [
				"[[alertsSignature]] · You are receiving this because this address is an alert destination for your organization.",
			]),
		]),
	fragments: { detailRow: one(C.detailRow) },
}

export const TEMPLATES: ReadonlyArray<Template> = [weeklyDigest, webAnalyticsDigest, alertNotification]
