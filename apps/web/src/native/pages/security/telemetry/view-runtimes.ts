// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import {
	ADVISORY_SEVERITIES,
	type AdvisorySeverity,
	isUrgentSeverity,
	type RuntimeAdvisory,
} from "@maple/domain/runtime-advisories"
import { RUNTIME_PRODUCTS } from "@maple/domain/runtime-posture"
import { cn } from "@maple/ui/lib/utils"
import { emptyFrameClass } from "@maple/views/ui/empty.helpers"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import { NARROW_TWO_COLUMNS, ROOMY_COLUMN, WIDE_COLUMN } from "../sources"
import { AdvisorySeverityBadge } from "../Parts"
import {
	type CriticalUpgrade,
	criticalUpgrades,
	currentEntries,
	isSeenThisHour,
	type RuntimeEntry,
	runtimeEntries,
	runtimeLabelOf,
	runtimeTotals,
	sdkLabelOf,
} from "./derive"
import type { Runtimes } from "./derive"
import { TelemetryMessage as Message } from "./messages"
import { type Clock, MAPLE_PLAN_URL, TelemetryOnRamp } from "./view-exposure"
import type { Brand } from "@maple/domain/brand"
import { BRAND, isSafesight } from "../../../../platform/brand"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { vstackClass } from "@maple/views/ui/stack.helpers"
import { Array as Arr, String as Str } from "effect"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { RelativeTime } from "../../../kit/RelativeTime"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Badge } from "@maple/views/kit/Display"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

// The Runtimes tab: versions with critical CVEs to upgrade now, then each service's runtime and
// version against its release cycle and known vulnerabilities, worst first.

type H = Html.H<Message>

const BEHIND_HINT = "Patch releases often carry security fixes."

type Mark = Readonly<{
	label: string
	variant: "crit" | "warn" | "ok" | "muted"
	detail: string | null
	title?: string
}>

const markOf = (entry: RuntimeEntry): Mark => {
	const posture = entry.posture
	switch (posture.status) {
		case "end_of_life":
			return {
				label: "End of life",
				variant: "crit",
				detail: Arr.join(
					Arr.filter(
						[
							posture.eolFrom === null ? null : `since ${posture.eolFrom}`,
							`cycle ${posture.cycle}`,
						],
						(part) => part !== null,
					),
					" · ",
				),
			}
		case "behind":
			return {
				label: "Update available",
				variant: "warn",
				detail: posture.latest === null ? null : `latest ${posture.latest}`,
				title: BEHIND_HINT,
			}
		case "supported":
			return { label: "Supported", variant: "ok", detail: null }
		case "no_version":
			return { label: "No version reported", variant: "muted", detail: null }
		case "unknown_cycle":
			return { label: "Unrecognized release", variant: "muted", detail: null }
		case "emulated":
			return {
				label: "Not checked",
				variant: "muted",
				detail: "reports a Node.js compatibility version",
				title: "Bun and Deno report the Node.js version they are compatible with, not their own.",
			}
		case "catalog_unavailable":
			return { label: "Release data unavailable", variant: "muted", detail: null }
		case "untracked":
			return { label: "Not tracked", variant: "muted", detail: null }
	}
}

const REPLACED_MARK: Mark = {
	label: "Replaced",
	variant: "muted",
	detail: "a newer version took over",
	title: "This version stopped reporting after another one of this service started. It counts toward no totals.",
}

const statusCell = (h: H, entry: RuntimeEntry) => {
	const mark = entry.replaced ? REPLACED_MARK : markOf(entry)
	return h.div
		.class(vstackClass({ gap: "1", align: "start", shrink: true }))
		.attr("title", !(mark.title === undefined) ? mark.title : undefined)
		.children(
			Badge(h, { variant: mark.variant }).children(mark.label),
			mark.detail === null
				? []
				: [
						Typography(h, { size: "xs", tone: "muted", className: "whitespace-nowrap" }).children(
							mark.detail,
						),
					],
		)
}

const runtimeCell = (h: H, entry: RuntimeEntry) =>
	HStack(h, { gap: "1.5", align: "baseline", inline: true, as: "span" }).children(
		runtimeLabelOf(entry),
		entry.row.runtimeVersion === ""
			? []
			: [Typography(h, { size: "xs", tone: "muted", mono: true }).children(entry.row.runtimeVersion)],
	)

const severityCounts = (counts: Record<AdvisorySeverity, number>): string =>
	Arr.join(
		Arr.map(
			Arr.filter(ADVISORY_SEVERITIES, (severity) => counts[severity] > 0),
			(severity) => `${counts[severity]} ${severity}`,
		),
		" · ",
	)

const notScannedReason = ({ posture, row }: RuntimeEntry): string => {
	switch (posture.status) {
		case "no_version":
			return "This service reports no runtime version to check"
		case "emulated": {
			const label = RUNTIME_PRODUCTS[posture.product].label
			return `This service reports the Node.js version ${label} emulates, not its own; send ${label}'s version as process.runtime.version`
		}
		default:
			// Every tracked runtime has an advisory source, so what is left is untracked.
			return Str.trim(row.runtimeName) === ""
				? "This service reports no runtime: set process.runtime.name and process.runtime.version"
				: "Maple does not track versions of this runtime"
	}
}

const vulnerabilitiesCell = (h: H, entry: RuntimeEntry) => {
	const vulnerabilities = entry.vulnerabilities
	switch (vulnerabilities.status) {
		case "not_covered":
			return Typography(h, { size: "xs", tone: "muted" })
				.attr("title", notScannedReason(entry))
				.children("Not scanned")
		case "not_checked":
			return Typography(h, { size: "xs", tone: "muted" })
				.attr(
					"title",
					"Not read on this visit: each visit checks the 96 busiest versions and reads up to 24 new ones",
				)
				.children("Not checked yet")
		case "unavailable":
			return Typography(h, { size: "xs", tone: "muted" }).children("Unavailable")
		case "checked": {
			const summary = vulnerabilities.summary
			if (summary.worst === null)
				return Typography(h, { size: "xs", tone: "muted" }).children("None known")
			// History, not a finding: no alarm colour on a version no longer running.
			if (entry.replaced)
				return Typography(h, { size: "xs", tone: "muted" }).children(severityCounts(summary.counts))
			const rest = summary.total - summary.counts[summary.worst]
			return VStack(h, { gap: "1", align: "start", shrink: true })
				.attr("title", severityCounts(summary.counts))
				.children(
					HStack(h, {
						gap: "1.5",
						align: "center",
						as: "span",
						className: "whitespace-nowrap",
					}).children(
						AdvisorySeverityBadge(h, summary.worst),
						Typography(h, { size: "xs", numeric: true }).children(
							String(summary.counts[summary.worst]),
						),
					),
					rest === 0
						? []
						: [
								Typography(h, {
									size: "xs",
									tone: "muted",
									className: "whitespace-nowrap",
								}).children(`${rest} more`),
							],
				)
		}
	}
}

const runtimesTable = (h: H, entries: ReadonlyArray<RuntimeEntry>, nowMs: number, timeZone: string) =>
	Panel(h, { className: "overflow-hidden" }).children(
		PanelHeader(h, {
			title: "Runtimes by service",
			action: Typography(h, { size: "xs", tone: "muted" }).children("Needs attention first"),
		}),
		Table(h, { ariaLabel: "Service runtimes" }).children(
			TableHeader(h).children(
				TableRow(h).children(
					TableHead(h, ["Service"]),
					TableHead(h, ["Runtime"], WIDE_COLUMN),
					TableHead(h, ["Status"], WIDE_COLUMN),
					TableHead(h, ["Vulnerabilities"], WIDE_COLUMN),
					TableHead(h, ["SDK"], ROOMY_COLUMN),
					TableHead(h, ["Last seen"], WIDE_COLUMN),
				),
			),
			TableBody(h).children(
				Arr.map(entries, (entry) =>
					TableRow(h)
						.key(
							`${entry.row.service}|${entry.row.environment}|${entry.row.runtimeName}|${entry.row.runtimeVersion}|${entry.row.sdkName}|${entry.row.sdkVersion}`,
						)
						.children(
							TableCell(h).children(
								VStack(h, { shrink: true, as: "span" }).children(
									Typography(h, { weight: "medium", truncate: true }).children(
										entry.row.service,
									),
									h.span.class("text-sm sm:hidden").children(runtimeCell(h, entry)),
									h.span
										.class("flex flex-wrap items-start gap-x-3 gap-y-1 pt-1 sm:hidden")
										.children(statusCell(h, entry), vulnerabilitiesCell(h, entry)),
									entry.row.environment === ""
										? []
										: [
												Typography(h, {
													size: "xs",
													tone: "muted",
													truncate: true,
												}).children(entry.row.environment),
											],
								),
							),
							TableCell(h, WIDE_COLUMN).children(runtimeCell(h, entry)),
							TableCell(h, WIDE_COLUMN).children(statusCell(h, entry)),
							TableCell(h, WIDE_COLUMN).children(vulnerabilitiesCell(h, entry)),
							TableCell(
								h,
								cn(typographyClass({ size: "xs", tone: "muted" }), ROOMY_COLUMN),
							).children(sdkLabelOf(entry.row)),
							TableCell(h, WIDE_COLUMN).children(
								isSeenThisHour(entry.row.lastSeen, nowMs)
									? Typography(h, {
											size: "xs",
											tone: "muted",
											className: "whitespace-nowrap",
										}).children("This hour")
									: RelativeTime(h, {
											value: entry.row.lastSeen,
											nowMs,
											timeZone,
											variant: "orDate",
											className: typographyClass({
												size: "xs",
												tone: "muted",
												className: "whitespace-nowrap",
											}),
										}),
							),
						),
				),
			),
		),
	)

const totalsRail = (h: H, entries: ReadonlyArray<RuntimeEntry>) => {
	const totals = runtimeTotals(entries)
	const services = (value: number) => (value === 1 ? "service" : "services")
	return StatRail(h, { columns: 4, className: NARROW_TWO_COLUMNS }).children(
		StatRailItem(h, {
			eyebrow: "Services",
			value: String(totals.services),
			compact: true,
			subline:
				totals.noVersion > 0
					? `${totals.noVersion} without a runtime version`
					: "reporting spans this week",
		}),
		StatRailItem(h, {
			eyebrow: "Upgrade now",
			value: String(totals.urgent),
			tone: totals.urgent > 0 ? "crit" : undefined,
			compact: true,
			subline: `${services(totals.urgent)} with a critical or high CVE`,
		}),
		StatRailItem(h, {
			eyebrow: "End of life",
			value: String(totals.endOfLife),
			tone: totals.endOfLife > 0 ? "crit" : undefined,
			compact: true,
			subline: `${services(totals.endOfLife)} on an unsupported release`,
		}),
		StatRailItem(h, {
			eyebrow: "Update available",
			value: String(totals.behind),
			tone: totals.behind > 0 ? "warn" : undefined,
			compact: true,
			subline: `${services(totals.behind)} behind the latest patch`,
		}),
	)
}

const noVersionNote = (h: H) =>
	Alert(h, { variant: "info", role: "status" }).children(
		Icon(h, "CircleInfoIcon"),
		AlertTitle(h).children("Some services report no runtime version"),
		AlertDescription(h).children(
			h.p(
				"They send no ",
				InlineCode(h).children("process.runtime.version"),
				" resource attribute. Most OpenTelemetry SDKs set it automatically; otherwise set it in the service's resource attributes.",
			),
		),
	)

const footnote = (h: H) =>
	Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
		"Release data from ",
		TextLink(h, { tone: "muted", className: "underline", href: "https://endoflife.date" })
			.attrs({ target: "_blank", rel: "noopener noreferrer" })
			.children("endoflife.date"),
		", vulnerabilities from ",
		TextLink(h, { tone: "muted", className: "underline", href: "https://osv.dev" })
			.attrs({ target: "_blank", rel: "noopener noreferrer" })
			.children("OSV.dev"),
		" and, for Bun and Deno, their GitHub security advisories.",
	)

const ADVISORIES_SHOWN = 3

const UPGRADES_COPY =
	"These runtime versions have known critical or high severity vulnerabilities. The version shown is the lowest that fixes all of them that have a fix."

const advisoryRow = (h: H, advisory: RuntimeAdvisory) =>
	HStack(h, { gap: "3", align: "baseline", shrink: true, as: "li" }).children(
		TextLink(h, { isMono: true, size: "xs", className: "shrink-0", href: advisory.url })
			.attrs({ target: "_blank", rel: "noopener noreferrer" })
			.children(advisory.id),
		AdvisorySeverityBadge(h, advisory.severity, "shrink-0"),
		h.span
			.class("min-w-0 flex-1 truncate text-muted-foreground")
			.attr("title", advisory.summary ?? "")
			.children(advisory.summary ?? "No summary published"),
		advisory.fixedIn === null
			? []
			: [
					Typography(h, {
						size: "xs",
						tone: "muted",
						mono: true,
						className: "shrink-0 whitespace-nowrap",
					}).children(`fixed in ${advisory.fixedIn}`),
				],
	)

const upgradeAdvice = (upgrade: CriticalUpgrade): string => {
	const { upgradeTo, unfixed } = upgrade.summary
	const advice = upgradeTo === null ? "No fixed release yet" : `Upgrade to ${upgradeTo} or later`
	return unfixed === 0 || upgradeTo === null ? advice : `${advice} · ${unfixed} without a fix yet`
}

const upgradeItem = (h: H, upgrade: CriticalUpgrade) => {
	const urgent = Arr.filter(upgrade.advisories, (advisory) => isUrgentSeverity(advisory.severity))
	const hidden = upgrade.summary.total - Math.min(urgent.length, ADVISORIES_SHOWN)
	const isEndOfLife = upgrade.entry.posture.status === "end_of_life"
	return VStack(h, { gap: "2", as: "li", className: "py-3" })
		.key(upgrade.key)
		.children(
			HStack(h, {
				align: "baseline",
				justify: "between",
				wrap: true,
				className: "gap-x-4 gap-y-1",
			}).children(
				HStack(h, {
					align: "baseline",
					wrap: true,
					shrink: true,
					as: "span",
					className: "gap-x-2",
				}).children(
					Typography(h, { weight: "medium" }).children(
						`${runtimeLabelOf(upgrade.entry)} ${upgrade.entry.row.runtimeVersion}`,
					),
					Typography(h, { size: "xs", tone: "muted", truncate: true }).children(
						Arr.join(upgrade.services, ", "),
					),
				),
				HStack(h, { gap: "2", align: "center", as: "span", className: "text-sm" }).children(
					Typography(h, { size: "xs", tone: "muted" }).children(
						severityCounts(upgrade.summary.counts),
					),
					Typography(h, { weight: "medium" }).children(upgradeAdvice(upgrade)),
				),
			),
			isEndOfLife
				? [
						Typography(h, { size: "xs", tone: "error", as: "p" }).children(
							"This release line is end of life and gets no further fixes: move to a supported one.",
						),
					]
				: [],
			VStack(h, { gap: "1.5", as: "ul", className: typographyClass({ size: "sm" }) }).children(
				Arr.map(urgent.slice(0, ADVISORIES_SHOWN), (advisory) => advisoryRow(h, advisory)),
			),
			hidden > 0
				? [
						Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
							`and ${hidden} more known for this version`,
						),
					]
				: [],
		)
}

const upgradesPanel = (h: H, upgrades: ReadonlyArray<CriticalUpgrade>) =>
	Panel(h, { edge: "crit", className: "overflow-hidden" }).children(
		PanelHeader(h, {
			className: "bg-severity-error-a1",
			title: HStack(h, { gap: "2", as: "span" }).children(
				Icon(h, "CircleWarningIcon", { size: 16, className: "shrink-0 text-severity-error" }),
				upgrades.length === 1
					? "1 runtime version to upgrade now"
					: `${upgrades.length} runtime versions to upgrade now`,
			),
		}),
		h.p
			.class("max-w-3xl px-4 pt-3 pb-1 font-prose text-sm text-muted-foreground")
			.children(UPGRADES_COPY),
		DividedList(h, { as: "ul", bordered: false, className: "px-4 pb-1" }).children(
			Arr.map(upgrades, (upgrade) => upgradeItem(h, upgrade)),
		),
	)

const runtimesEmpty = (h: H, brand: Brand, planUrl: string | null) =>
	isSafesight(brand)
		? TelemetryOnRamp(h, {
				icon: "MicrochipIcon",
				title: "No runtimes reported yet",
				description:
					"Runtimes lists the language runtimes your services run and flags the ones past end of life, read from the telemetry they send. Not sending telemetry to Maple yet? That takes a Maple plan.",
				planUrl,
			})
		: mapleRuntimesEmpty(h)

const mapleRuntimesEmpty = (h: H) =>
	Empty(h, emptyFrameClass("dashed")).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "MicrochipIcon")),
			EmptyTitle(h).children("No runtimes reported yet"),
			EmptyDescription(h).children(
				h.span(
					"This page lists the runtime each service reports through ",
					InlineCode(h).children("process.runtime.name"),
					" and ",
					InlineCode(h).children("process.runtime.version"),
					". Rows appear as spans arrive.",
				),
			),
		),
	)

/** The tab's panels over the week's runtimes, or its empty state (Safesight's is an on-ramp to Maple). */
export const runtimesBody = (
	h: H,
	runtimes: Runtimes,
	clock: Clock,
	brand: Brand = BRAND,
	planUrl: string | null = MAPLE_PLAN_URL,
): ReadonlyArray<View.Content<Message>> => {
	const entries = runtimeEntries(runtimes)
	if (entries.length === 0) return [runtimesEmpty(h, brand, planUrl)]
	const hasNoVersion = Arr.some(currentEntries(entries), (entry) => entry.posture.status === "no_version")
	const upgrades = criticalUpgrades(entries)
	return [
		totalsRail(h, entries),
		...(upgrades.length > 0 ? [upgradesPanel(h, upgrades)] : []),
		...(hasNoVersion ? [noVersionNote(h)] : []),
		VStack(h, { gap: "2" }).children(runtimesTable(h, entries, clock.nowMs, clock.timeZone), footnote(h)),
	]
}
