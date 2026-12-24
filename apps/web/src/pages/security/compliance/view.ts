/** The Compliance page's pieces (Effect UI): the frameworks, the readiness rail and the controls table. */
import type { ComplianceFrameworkId, ControlStatus } from "@maple/domain/compliance"
import type {
	ComplianceControlResult,
	ComplianceFindingEvidence,
	ComplianceFrameworkSummary,
} from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { emptyFrameClass } from "@maple/views/kit/empty.helpers"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import { LinkTabStrip } from "../../../kit/LinkTabStrip"
import { PanelToolbar } from "../../../kit/PanelToolbar"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import { SecuritySeverityBadge } from "../Parts"
import { WIDE_COLUMN } from "../sources"
import {
	CIS_EVIDENCE_NOTE,
	type Controls,
	evidenceHref,
	FRAMEWORKS,
	frameworkHref,
	frameworkSummaryOf,
	isNothingConnected,
	missingCoverageOf,
	readinessOf,
	readSourcesLabel,
	resourcesLabel,
	STATUS_LABEL,
	STATUS_SHORT_LABEL,
	type Summary,
} from "./derive"
import { ComplianceMessage as Msg } from "./messages"

type H = Html.H<Msg>

const READINESS_NOTE =
	"Statuses come only from the signals Maple collects. An audit also covers policies, people and process that Maple cannot see."

const STATUS_BADGE = {
	passing: "ok",
	failing: "crit",
	no_evidence: "warn",
	unknown: "muted",
	not_covered: "muted",
} as const satisfies Record<ControlStatus, "ok" | "crit" | "warn" | "muted">

const EmptyState = (h: H, iconName: IconName, title: string, description: string) =>
	Empty(h, emptyFrameClass("dashed")).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, iconName)),
			EmptyTitle(h).children(title),
			EmptyDescription(h).children(description),
		),
	)

export const Forbidden = (h: H) =>
	EmptyState(
		h,
		"LockIcon",
		"Compliance is visible to admins and engineers only",
		"Controls list findings from every security source, so only admins and engineers can open them. Ask an admin of this organization for access.",
	)

export const Disabled = (h: H) =>
	EmptyState(
		h,
		"ShieldIcon",
		"Compliance is not enabled for this organization",
		"Each source's findings are still on its own page in the rail.",
	)

const FrameworkTabs = (h: H, current: ComplianceFrameworkId, summary: Summary) =>
	LinkTabStrip<Msg>(
		h,
		"Frameworks",
		Arr.map(FRAMEWORKS, (framework) => {
			const tally = frameworkSummaryOf(summary, framework.id)
			return {
				key: framework.id,
				href: frameworkHref(framework.id),
				label: framework.name,
				count: tally === undefined || tally.failing === 0 ? undefined : tally.failing,
				countTone: "error" as const,
				isCurrent: framework.id === current,
				isRouteActive: framework.id === current,
			}
		}),
	)

const Readiness = (h: H, framework: ComplianceFrameworkSummary) =>
	StatRail(h, { columns: framework.unknown > 0 ? 5 : 4 }).children(
		StatRailItem(h, {
			eyebrow: "Passing",
			value: String(framework.passing),
			tone: framework.passing > 0 ? "ok" : "neutral",
			subline: `${readinessOf(framework)} controls Maple can see`,
		}),
		StatRailItem(h, {
			eyebrow: "Failing",
			value: String(framework.failing),
			tone: framework.failing > 0 ? "crit" : "neutral",
			subline: "Open findings behind them",
		}),
		StatRailItem(h, {
			eyebrow: "No evidence yet",
			value: String(framework.noEvidence),
			tone: framework.noEvidence > 0 ? "warn" : "neutral",
			subline: "A source could speak to them",
		}),
		...(framework.unknown > 0
			? [
					StatRailItem(h, {
						eyebrow: "Unknown",
						value: String(framework.unknown),
						subline: "A source they need was not read",
					}),
				]
			: []),
		StatRailItem(h, {
			eyebrow: "Outside what Maple can see",
			value: String(framework.notCovered),
			subline: "Policies, people and process",
		}),
	)

const FindingLine = (h: H, finding: ComplianceFindingEvidence) =>
	HStack(h, { gap: "2", align: "center", className: "min-w-0" }).children(
		SecuritySeverityBadge(
			h,
			finding.severity === "info" ? "informational" : finding.severity,
			"shrink-0",
		),
		Typography(h, { size: "xs", truncate: true, as: "div", className: "min-w-0" }).children(
			TextLink(h, {
				href: evidenceHref(finding.link),
				tone: "inherit",
				className: "block truncate",
			}).children(finding.title),
		),
	)

const Muted = (h: H, text: string) => Typography(h, { size: "xs", tone: "muted", as: "div" }).children(text)

/** What speaks for a control: its open findings, the checks it passed, and the setup behind it. */
const Evidence = (h: H, control: ComplianceControlResult) => {
	if (control.status === "not_covered") return [Muted(h, "Needs evidence from outside Maple")]
	const more = Num.subtract(control.failingCount, control.failing.length)
	return [
		...(control.status === "unknown"
			? [Muted(h, `Not read this time: ${readSourcesLabel(control.unavailable)}`)]
			: []),
		...Arr.map(control.failing, (finding) => FindingLine(h, finding)),
		...(more > 0 ? [Muted(h, `and ${more} more open ${more === 1 ? "finding" : "findings"}`)] : []),
		...Arr.map(control.passed, (check) =>
			Muted(h, `${check.securityControlId} passed on ${resourcesLabel(check.checks)}`),
		),
		...Arr.map(control.coverage, (entry) =>
			Muted(
				h,
				!entry.present
					? `To do: ${entry.label}`
					: entry.supporting === true
						? `${entry.label} (supporting, not enough alone)`
						: entry.label,
			),
		),
	]
}

/** On a phone the Evidence column is gone: the open findings count rides under the name. */
const phoneEvidence = (control: ComplianceControlResult): string =>
	control.failingCount > 0
		? `${control.failingCount} open ${control.failingCount === 1 ? "finding" : "findings"}`
		: ""

const ControlRow = (h: H, control: ComplianceControlResult) => {
	const small = typographyClass({ size: "2xs", tone: "muted" })
	const phone = phoneEvidence(control)
	return TableRow(h)
		.key(control.id)
		.children(
			TableCell(h, "w-20 align-top").children(
				Typography(h, { size: "xs", mono: true, className: "whitespace-nowrap" }).children(
					control.id,
				),
			),
			TableCell(h, "max-w-40 align-top sm:max-w-80").children(
				VStack(h, { shrink: true }).children(
					Typography(h, { weight: "medium", truncate: true, as: "div" }).children(control.name),
					TruncatedText(h, { text: control.description, tooltip: "overflow", className: small }),
					phone !== "" &&
						Typography(h, { size: "2xs", tone: "muted", className: "sm:hidden" }).children(phone),
				),
			),
			TableCell(h, "align-top sm:w-40").children(
				Badge(h, { variant: STATUS_BADGE[control.status] }).children(
					h.span.class("sm:hidden").children(STATUS_SHORT_LABEL[control.status]),
					h.span.class("hidden sm:inline").children(STATUS_LABEL[control.status]),
				),
			),
			TableCell(h, `max-w-96 align-top ${WIDE_COLUMN}`).children(
				VStack(h, { gap: "1", shrink: true }).children(...Evidence(h, control)),
			),
		)
}

const ControlsTable = (h: H, controls: Controls) =>
	Table(h, { ariaLabel: `${controls.framework.name} controls` }).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, ["Control"], "w-20"),
				TableHead(h, ["Requirement"]),
				TableHead(h, ["Status"], "sm:w-40"),
				TableHead(h, ["Evidence"], WIDE_COLUMN),
			),
		),
		TableBody(h).children(Arr.map(controls.controls, (control) => ControlRow(h, control))),
	)

export type ExportShown = "idle" | "exporting" | "failed"

const Toolbar = (h: H, controls: Controls, exportState: ExportShown) =>
	PanelToolbar(h).children(
		VStack(h, { grow: true, shrink: true }).children(
			Typography(h, { size: "sm", weight: "medium", as: "div" }).children(controls.framework.name),
			Typography(h, { size: "2xs", tone: "muted", as: "div" }).children(controls.framework.version),
		),
		exportState === "failed" &&
			Typography(h, { size: "xs", tone: "error" }).children("Export failed. Try again."),
		Button(h, { variant: "outline", size: "sm", isLoading: exportState === "exporting" }, [
			Icon(h, "DownloadIcon"),
			"Export CSV",
		]).on("click", Msg.ClickedExport()),
	)

/** A source that could not be read: controls it feeds read unknown unless something fails them. */
const UnreadNotice = (h: H, unavailable: Controls["unavailable"]) =>
	Alert(h, { variant: "warn", size: "sm" }).children(
		Icon(h, "CircleWarningIcon"),
		AlertTitle(h).children("Some sources couldn't be read"),
		AlertDescription(h).children(
			`${readSourcesLabel(unavailable)} could not be read this time. Controls they feed show Unknown, unless an open finding from another source already fails them.`,
		),
	)

const InfoNotice = (h: H, title: string, description: string) =>
	Alert(h, { variant: "info", size: "sm" }).children(
		Icon(h, "CircleInfoIcon"),
		AlertTitle(h).children(title),
		AlertDescription(h).children(description),
	)

/** CIS AWS with Security Hub on and no v3.0.0 result: why, and what to turn on. */
const CisNotice = (h: H, summary: Summary, controls: Controls) => {
	const note = CIS_EVIDENCE_NOTE[controls.cisEvidence]
	const securityHubOn = Arr.some(
		summary.coverage,
		(entry) => entry.key === "securityhub_enabled" && entry.present,
	)
	return controls.framework.id !== "cis_aws" || note === undefined || !securityHubOn
		? []
		: [InfoNotice(h, "Why CIS AWS shows no evidence yet", note)]
}

const MissingLine = (h: H, summary: Summary) => {
	const missing = missingCoverageOf(summary)
	// An unread source's row says it was not checked, which is no advice; the notice above covers it.
	return missing.length === 0 || summary.unavailable.length > 0 || isNothingConnected(summary)
		? []
		: [
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					`More evidence once you: ${Arr.join(
						Arr.map(missing, (entry) => entry.label),
						"; ",
					)}.`,
				),
			]
}

export const LoadedBody = (
	h: H,
	options: Readonly<{
		framework: ComplianceFrameworkId
		summary: Summary
		controls: Controls
		isRefetching: boolean
		exportState: ExportShown
	}>,
) => {
	const { summary, controls, isRefetching } = options
	return [
		FrameworkTabs(h, options.framework, summary),
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(READINESS_NOTE),
		...(isNothingConnected(summary)
			? [
					InfoNotice(
						h,
						"No sources connected yet",
						"Connect AWS or Google Cloud, a repository or a Fleet server from the rail. Controls gain evidence as their findings and checks arrive.",
					),
				]
			: []),
		...(controls.unavailable.length === 0 ? [] : [UnreadNotice(h, controls.unavailable)]),
		...CisNotice(h, summary, controls),
		Readiness(h, controls.framework),
		Panel(h, { className: "overflow-hidden" }).children(
			Toolbar(h, controls, options.exportState),
			VStack(h, { className: refreshingClass(isRefetching) })
				.attr("aria-busy", isRefetching ? "true" : "false")
				.children(ControlsTable(h, controls)),
		),
		...MissingLine(h, summary),
	]
}
