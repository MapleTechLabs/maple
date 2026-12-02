// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { AppRoute, hrefOf } from "../../../../route"
import { type BadgeBaseOptions } from "@maple/views/ui/display.helpers"
import { emptyFrameClass } from "@maple/views/ui/empty.helpers"
import { type IconName } from "@maple/views/ui/icon.helpers"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import { NARROW_TWO_COLUMNS, WIDE_COLUMN } from "../sources"
import { Placeholder } from "../Parts"
import { TIMELINE_BUCKET_SECONDS } from "../../../queries/security-telemetry"
import {
	type CatchAllService,
	type CategoryRow,
	catchAllServices,
	categoryLabelOf,
	categoryRows,
	exposedRows,
	exposureTotals,
	isExposedCapped,
	isExposureEmpty,
	SOURCES_SHOWN,
	timelineValues,
} from "./derive"
import type { Exposure } from "./derive"
import { TelemetryMessage as Message } from "./messages"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, String as Str } from "effect"
import type { Brand } from "@maple/domain/brand"
import { BRAND, isSafesight } from "../../../../platform/brand"
import {
	ATTACK_STAGE_LABELS,
	SCANNER_KIND_LABELS,
	type ScannerKind,
	attackChainReasons,
	scannerKindOf,
} from "@maple/domain/security-telemetry"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { RelativeTime } from "../../../kit/RelativeTime"
import { Badge } from "@maple/views/kit/Display"
import { LinkButton } from "@maple/views/kit/Button"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

// The Exposure tab: probe paths a service answered, the week's totals, categories and sources.

type H = Html.H<Message>
export type Clock = Readonly<{ nowMs: number; timeZone: string }>

const lastSeen = (h: H, clock: Clock, value: string) =>
	RelativeTime(h, {
		value,
		nowMs: clock.nowMs,
		timeZone: clock.timeZone,
		variant: "orDate",
		className: typographyClass({ size: "xs", tone: "muted", className: "whitespace-nowrap" }),
	})

const count = (value: number): string => formatNumber(value)

const EXPOSED_COPY =
	"A scanner asked for something that should never be public and the service answered with a 2xx. Check that the response does not contain it. Services that answer almost every path are listed separately as likely catch-all routes."

const sampleTraceLink = (h: H, traceId: string) =>
	TextLink(h, {
		tone: "muted",
		size: "xs",
		className: "whitespace-nowrap",
		href: hrefOf(AppRoute.Trace({ traceId, search: {} })),
	}).children("Sample trace")

const exposedPanel = (h: H, clock: Clock, rows: Exposure["exposed"], capped: boolean) =>
	Panel(h, { edge: "crit", className: "overflow-hidden" }).children(
		PanelHeader(h, {
			className: "bg-severity-error-a1",
			title: HStack(h, { gap: "2", as: "span" }).children(
				Icon(h, "CircleWarningIcon", { size: 16, className: "shrink-0 text-severity-error" }),
				`${rows.length}${capped ? "+" : ""} probe ${rows.length === 1 && !capped ? "path" : "paths"} answered with a success`,
			),
		}),
		h.p.class("max-w-3xl px-4 pt-3 pb-1 font-prose text-sm text-muted-foreground").children(EXPOSED_COPY),
		Table(h, { ariaLabel: "Probe paths answered with a success" }).children(
			TableHeader(h).children(
				TableRow(h).children(
					TableHead(h, ["Service"]),
					TableHead(h, ["Path"], WIDE_COLUMN),
					TableHead(h, ["Category"], WIDE_COLUMN),
					TableHead(h, ["Status"]),
					TableHead(h, ["Requests"], cn("text-right", WIDE_COLUMN)),
					TableHead(h, ["Last seen"], WIDE_COLUMN),
					TableHead(h, [h.span.class("sr-only").children("Trace")], WIDE_COLUMN),
				),
			),
			TableBody(h).children(
				Arr.map(rows, (row) =>
					TableRow(h)
						.key(`${row.service}|${row.host}|${row.path}|${row.httpStatus}`)
						.children(
							TableCell(h, "font-medium").children(
								row.service,
								h.span
									.class(
										"block max-w-60 truncate font-mono text-xs font-normal text-muted-foreground sm:hidden",
									)
									.children(row.path),
								row.sampleTraceId === ""
									? []
									: [
											h.span
												.class("block font-normal sm:hidden")
												.children(sampleTraceLink(h, row.sampleTraceId)),
										],
							),
							TableCell(h, WIDE_COLUMN).children(
								h.span
									.class("block max-w-80 truncate font-mono text-xs")
									.attr("title", `${row.host}${row.path}`)
									.children(Typography(h, { tone: "muted" }).children(row.host), row.path),
							),
							TableCell(
								h,
								cn(typographyClass({ size: "xs", tone: "muted" }), WIDE_COLUMN),
							).children(categoryLabelOf(row.signature)),
							TableCell(h).children(
								Badge(h, { variant: "crit", mono: true }).children(String(row.httpStatus)),
							),
							TableCell(
								h,
								cn(typographyClass({ numeric: true, className: "text-right" }), WIDE_COLUMN),
							).children(count(row.requests)),
							TableCell(h, WIDE_COLUMN).children(lastSeen(h, clock, row.lastSeen)),
							TableCell(h, cn("text-right", WIDE_COLUMN)).children(
								row.sampleTraceId === "" ? [] : [sampleTraceLink(h, row.sampleTraceId)],
							),
						),
				),
			),
		),
	)

const totalsRail = (h: H, clock: Clock, exposure: Exposure) => {
	const totals = exposureTotals(exposure)
	const floor = totals.isSignaturesCapped ? "+" : ""
	const exposedCount = exposedRows(exposure).length
	const catchAllCount = catchAllServices(exposure).length
	const plus = isExposedCapped(exposure) ? "+" : ""
	return StatRail(h, { columns: 4, className: NARROW_TWO_COLUMNS }).children(
		StatRailItem(h, {
			eyebrow: "Probe requests",
			value: `${count(totals.probeRequests)}${floor}`,
			spark: timelineValues(exposure, clock.nowMs, TIMELINE_BUCKET_SECONDS, 28),
			subline: "paths only scanners ask for",
		}),
		StatRailItem(h, {
			eyebrow: "Scanner requests",
			value: `${count(totals.scannerRequests)}${floor}`,
			compact: true,
			subline: "named tools on ordinary paths",
		}),
		StatRailItem(h, {
			eyebrow: "Clients",
			value: totals.isSourcesCapped ? `${SOURCES_SHOWN}+` : String(totals.sources),
			compact: true,
			subline:
				totals.attackChains > 0
					? `${totals.attackChains}${totals.isSourcesCapped ? ` of the ${SOURCES_SHOWN} listed` : ""} ran an attack chain`
					: totals.isSourcesCapped
						? `client addresses, the ${SOURCES_SHOWN} most active listed`
						: "distinct client addresses",
		}),
		StatRailItem(h, {
			eyebrow: "Services probed",
			value: `${totals.servicesProbed}${floor}`,
			compact: true,
			subline:
				exposedCount > 0
					? `${exposedCount}${plus} answered ${exposedCount === 1 && plus === "" ? "path" : "paths"}`
					: catchAllCount > 0
						? `${catchAllCount} likely catch-all ${catchAllCount === 1 ? "route" : "routes"}`
						: "none answered a sensitive probe",
		}),
	)
}

const CATCH_ALL_COPY =
	"These services answer almost every probe path with a success, which usually means they serve the same page for any path. Their answered probes are left out above."

const catchAllPanel = (h: H, services: ReadonlyArray<CatchAllService>) =>
	Panel(h).children(
		PanelHeader(h, { title: "Likely catch-all routes" }),
		h.p
			.class("max-w-3xl px-4 pt-3 pb-1 font-prose text-sm text-muted-foreground")
			.children(
				Arr.some(services, (entry) => entry.sampleTraceId !== "")
					? `${CATCH_ALL_COPY} Open a sample trace to confirm nothing real is served.`
					: `${CATCH_ALL_COPY} Check one response to confirm nothing real is served.`,
			),
		DividedList(h, { as: "ul", bordered: false, className: "px-4 pb-2 text-sm" }).children(
			Arr.map(services, (entry) =>
				HStack(h, {
					gap: "4",
					align: "center",
					justify: "between",
					as: "li",
					className: "py-2",
				}).children(
					ServiceLabel(h, { serviceName: entry.service, weight: "medium" }),
					HStack(h, { gap: "4", as: "span" }).children(
						Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
							`${entry.answered} of ${entry.probed} sensitive probe paths answered`,
						),
						entry.sampleTraceId === ""
							? []
							: [
									TextLink(h, {
										tone: "muted",
										size: "xs",
										className: "whitespace-nowrap",
										href: hrefOf(
											AppRoute.Trace({
												traceId: entry.sampleTraceId,
												search: {},
											}),
										),
									}).children("Sample trace"),
								],
					),
				),
			),
		),
	)

/** Answered probes alarm only where a success means something leaked; WordPress probes do not. */
const answeredCell = (h: H, row: CategoryRow) => {
	const isAlarming = row.category?.critical === true && row.answered > 0
	return h.span
		.class(
			cn(
				"inline-flex items-center justify-end gap-1.5 tabular-nums",
				isAlarming ? "text-severity-error" : "text-muted-foreground",
			),
		)
		.children(isAlarming ? [StatusDot(h, { tone: "crit" })] : [], count(row.answered))
}

const categoriesPanel = (h: H, rows: ReadonlyArray<CategoryRow>) =>
	Panel(h, { className: "overflow-hidden" }).children(
		PanelHeader(h, {
			title: "Categories",
			action: Typography(h, { size: "xs", tone: "muted" }).children(
				"Answered counts 2xx responses to probes in the path, catch-all routes left out",
			),
		}),
		Table(h, { ariaLabel: "Probe categories" }).children(
			TableHeader(h).children(
				TableRow(h).children(
					TableHead(h, ["Category"]),
					TableHead(h, ["Requests"], "text-right"),
					TableHead(h, ["Answered"], "text-right"),
					TableHead(h, ["Services"], cn("text-right", WIDE_COLUMN)),
					TableHead(h, ["Top signatures"], WIDE_COLUMN),
				),
			),
			TableBody(h).children(
				Arr.map(rows, (row) =>
					TableRow(h)
						.key(row.key)
						.children(
							TableCell(h, "font-medium max-sm:whitespace-normal").children(row.label),
							TableCell(
								h,
								typographyClass({ numeric: true, className: "text-right" }),
							).children(count(row.requests)),
							TableCell(h, "text-right").children(answeredCell(h, row)),
							TableCell(
								h,
								cn(typographyClass({ numeric: true, className: "text-right" }), WIDE_COLUMN),
							).children(String(row.services)),
							TableCell(h, WIDE_COLUMN).children(
								HStack(h, { gap: "1.5", wrap: true, as: "span" }).children(
									Arr.map(row.topSignatures, (signature) =>
										h.span
											.attr("title", `${count(signature.requests)} requests`)
											.key(signature.signature)
											.children(InlineCode(h).children(signature.signature)),
									),
								),
							),
						),
				),
			),
		),
	)

const SCANNER_KIND_LOOK = {
	agent: { variant: "crit", icon: "FaceRobotIcon" },
	vulnerability: { variant: "warn", icon: "CrosshairsIcon" },
	fuzzer: { variant: "done", icon: "FolderSearchIcon" },
	survey: { variant: "info", icon: "RadarIcon" },
} as const satisfies Record<
	ScannerKind,
	{ readonly variant: NonNullable<BadgeBaseOptions["variant"]>; readonly icon: IconName }
>

/** A named tool as a badge in its kind's tone and icon; an unnamed client as a quiet one. */
const scannerBadge = (h: H, scanner: string) => {
	const kind = scannerKindOf(scanner)
	if (scanner === "" || kind === undefined) {
		return Badge(h, { variant: "meta" }).children(scanner === "" ? "Unnamed" : scanner)
	}
	const look = SCANNER_KIND_LOOK[kind]
	return Badge(h, { variant: look.variant })
		.attr("title", SCANNER_KIND_LABELS[kind])
		.children(Icon(h, look.icon), scanner)
}

/** A red badge when the source ran an attack chain, over the stages or agent behind it, muted otherwise. */
const behaviorCell = (h: H, source: Exposure["sources"][number]) => {
	const reasons = attackChainReasons(source)
	const stages = Arr.map(source.stages ?? [], (stage) => ATTACK_STAGE_LABELS[stage].short)
	const agent = source.agent ?? ""
	const detail = stages.length > 0 ? Arr.join(stages, ", ") : agent !== "" ? `${agent} user agent` : "None"
	return VStack(h, { gap: "1", align: "start" }).children(
		reasons.length === 0
			? []
			: [Badge(h, { variant: "crit" }).attr("title", Arr.join(reasons, "\n")).children("Attack chain")],
		Typography(h, { size: "xs", tone: "muted", className: "max-w-36 whitespace-normal" }).children(
			detail,
		),
	)
}

const sourcesPanel = (h: H, clock: Clock, sources: Exposure["sources"]) =>
	Panel(h, { className: "overflow-hidden" }).children(
		PanelHeader(h, {
			title: "Top clients",
			action: Typography(h, { size: "xs", tone: "muted" }).children("Agents first, then most requests"),
		}),
		Table(h, { ariaLabel: "Top clients" }).children(
			TableHeader(h).children(
				TableRow(h).children(
					TableHead(h, ["Client address"]),
					TableHead(h, ["Tool"], WIDE_COLUMN),
					TableHead(h, ["Behavior"]),
					TableHead(h, ["User agent"], WIDE_COLUMN),
					TableHead(h, ["Requests"], "text-right"),
					TableHead(h, ["Distinct probes"], cn("text-right", WIDE_COLUMN)),
					TableHead(h, ["Last seen"], WIDE_COLUMN),
				),
			),
			TableBody(h).children(
				Arr.map(sources, (source) =>
					TableRow(h)
						.key(source.clientAddress)
						.children(
							TableCell(h, typographyClass({ size: "xs", mono: true })).children(
								source.clientAddress,
								source.scanner === ""
									? []
									: [
											HStack(h, { className: "pt-1 sm:hidden" }).children(
												scannerBadge(h, source.scanner),
											),
										],
							),
							TableCell(h, WIDE_COLUMN).children(scannerBadge(h, source.scanner)),
							TableCell(h).children(behaviorCell(h, source)),
							TableCell(h, WIDE_COLUMN).children(
								h.span
									.class("block max-w-56 truncate text-xs text-muted-foreground")
									.attr("title", source.userAgent)
									.children(source.userAgent === "" ? "None sent" : source.userAgent),
							),
							TableCell(
								h,
								typographyClass({ numeric: true, className: "text-right" }),
							).children(count(source.requests)),
							TableCell(
								h,
								cn(typographyClass({ numeric: true, className: "text-right" }), WIDE_COLUMN),
							).children(String(source.signatures)),
							TableCell(h, WIDE_COLUMN).children(lastSeen(h, clock, source.lastSeen)),
						),
				),
			),
		),
	)

/**
 * The Maple app's plan page (`VITE_MAPLE_APP_URL`), where a Safesight org adds the Maple plan that
 * ingests telemetry; null when the build does not know the Maple app.
 */
export const maplePlanUrlOf = (mapleAppUrl: string | undefined): string | null => {
	const base = Str.replace(/\/+$/, "")(Str.trim(mapleAppUrl ?? ""))
	return base === "" ? null : `${base}/settings/billing`
}

export const MAPLE_PLAN_URL = maplePlanUrlOf(import.meta.env.VITE_MAPLE_APP_URL)

/** Safesight's empty telemetry tab: what the tab would show, and a link to send telemetry through Maple. */
export const TelemetryOnRamp = (
	h: H,
	options: Readonly<{ icon: IconName; title: string; description: string; planUrl: string | null }>,
) =>
	Empty(h, emptyFrameClass("dashed")).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, options.icon)),
			EmptyTitle(h).children(options.title),
			EmptyDescription(h).children(options.description),
		),
		options.planUrl === null
			? null
			: EmptyContent(h).children(
					LinkButton(h, { href: options.planUrl, variant: "outline" }, [
						"See Maple plans",
						Icon(h, "ExternalLinkIcon"),
					]),
				),
	)

const exposureEmpty = (h: H, brand: Brand, planUrl: string | null) =>
	isSafesight(brand)
		? TelemetryOnRamp(h, {
				icon: "GlobeIcon",
				title: "No scanner traffic in the last 7 days",
				description:
					"Exposure shows scanners probing your endpoints for paths like /.env or /.git/config, read from your HTTP server telemetry. Not sending telemetry to Maple yet? That takes a Maple plan.",
				planUrl,
			})
		: mapleExposureEmpty(h)

const mapleExposureEmpty = (h: H) =>
	Empty(h, emptyFrameClass("dashed")).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "GlobeIcon")),
			EmptyTitle(h).children("No scanner traffic in the last 7 days"),
			EmptyDescription(h).children(
				"Maple watches your HTTP server spans for scanner probes, requests for paths like /.env, /.git/config or /actuator/env, and for scanning tools that name themselves. Collection started when this view shipped, so there is no history from before.",
			),
		),
	)

export const telemetryLoading = (h: H): ReadonlyArray<View.Content<Message>> => [
	h.div
		.class("grid grid-cols-2 gap-px xl:grid-cols-4")
		.attrs({ "aria-busy": "true", "aria-label": "Loading" })
		.children(...Array.from({ length: 4 }, () => Placeholder(h, "h-24"))),
	Placeholder(h, "h-64 w-full"),
]

/** The tab's panels over a week's traffic, or its empty state (Safesight's is an on-ramp to Maple). */
export const exposureBody = (
	h: H,
	exposure: Exposure,
	clock: Clock,
	brand: Brand = BRAND,
	planUrl: string | null = MAPLE_PLAN_URL,
): ReadonlyArray<View.Content<Message>> => {
	if (isExposureEmpty(exposure)) return [exposureEmpty(h, brand, planUrl)]
	const categories = categoryRows(exposure)
	const exposed = exposedRows(exposure)
	const catchAll = catchAllServices(exposure)
	return [
		totalsRail(h, clock, exposure),
		...(exposed.length === 0 ? [] : [exposedPanel(h, clock, exposed, isExposedCapped(exposure))]),
		...(catchAll.length === 0 ? [] : [catchAllPanel(h, catchAll)]),
		...(categories.length === 0 ? [] : [categoriesPanel(h, categories)]),
		...(exposure.sources.length === 0 ? [] : [sourcesPanel(h, clock, exposure.sources)]),
	]
}
