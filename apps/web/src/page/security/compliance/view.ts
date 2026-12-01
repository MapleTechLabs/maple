import type { ControlStatus } from "@maple/domain/compliance"
import type {
	ComplianceControlResult,
	ComplianceFindingEvidence,
	ComplianceFrameworkSummary,
} from "@maple/domain/http"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import * as Keyed from "@maple/views/data/keyed"
import { Array as Arr } from "effect"
import { Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { alert, alertDescription, alertTitle } from "@maple/views/ui/alert"
import { button } from "@maple/views/ui/button"
import { badge } from "@maple/views/ui/display"
import {
	empty,
	emptyDescription,
	emptyFrameClass,
	emptyHeader,
	emptyMedia,
	emptyTitle,
} from "@maple/views/ui/empty"
import { errorState } from "@maple/views/ui/error-state"
import { icon, type IconName } from "@maple/views/ui/icon"
import { panel } from "@maple/views/ui/panel"
import { hstack, vstack } from "@maple/views/ui/stack"
import { table, tableBody, tableCell, tableHead, tableHeader, tableRow } from "@maple/views/ui/table"
import { textLink } from "@maple/views/ui/text-link"
import { truncatedText } from "@maple/views/ui/truncated-text"
import { typography, typographyClass } from "@maple/views/ui/typography"
import type { PageViewInputs } from "../../contract"
import { panelToolbar } from "../../kit/panel-toolbar"
import { statRail, statRailItem } from "../../kit/stat-rail"
import { linkTabStrip } from "../../kit/underline-tabs"
import { securityLayout, securityRailFlags, WIDE_COLUMN } from "../kit/layout"
import { placeholderRows, securitySeverityBadge } from "../kit/parts"
import {
	evidenceHref,
	FRAMEWORKS,
	frameworkHref,
	frameworkSummaryOf,
	isNothingConnected,
	CIS_EVIDENCE_NOTE,
	missingCoverageOf,
	readinessOf,
	readSourcesLabel,
	resourcesLabel,
	screenOf,
	STATUS_LABEL,
	STATUS_SHORT_LABEL,
} from "./derive"
import type { Controls, Summary } from "./model"
import { Message, type Model } from "./model"

type H = HtmlBuilder<Message>

const READINESS_NOTE =
	"Statuses come only from the signals Maple collects. An audit also covers policies, people and process that Maple cannot see."

const STATUS_BADGE = {
	passing: "ok",
	failing: "crit",
	no_evidence: "warn",
	unknown: "muted",
	not_covered: "muted",
} as const satisfies Record<ControlStatus, "ok" | "crit" | "warn" | "muted">

const emptyState = (h: H, iconName: IconName, title: string, description: string): Html =>
	empty(
		h,
		[
			emptyHeader(h, [
				emptyMedia(h, { variant: "icon" }, [icon(h, iconName)]),
				emptyTitle(h, [title]),
				emptyDescription(h, [description]),
			]),
		],
		emptyFrameClass("dashed"),
	)

const forbidden = (h: H): Html =>
	emptyState(
		h,
		"LockIcon",
		"Compliance is visible to org admins and engineers only",
		"Controls list findings from every security source, so only admins and engineers can open them. Ask an admin of this organization for access.",
	)

const disabled = (h: H): Html =>
	emptyState(
		h,
		"ShieldIcon",
		"Compliance is not enabled for this organization",
		"Each source's findings are still on its own page in the rail.",
	)

const frameworkTabs = (h: H, model: Model, summary: Summary): Html =>
	linkTabStrip(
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
				isCurrent: framework.id === model.framework,
				isRouteActive: framework.id === model.framework,
			}
		}),
	)

const readiness = (h: H, framework: ComplianceFrameworkSummary): Html =>
	statRail(h, { columns: framework.unknown > 0 ? 5 : 4 }, [
		statRailItem(h, {
			eyebrow: "Passing",
			value: String(framework.passing),
			tone: framework.passing > 0 ? "ok" : "neutral",
			subline: `${readinessOf(framework)} controls Maple can see`,
		}),
		statRailItem(h, {
			eyebrow: "Failing",
			value: String(framework.failing),
			tone: framework.failing > 0 ? "crit" : "neutral",
			subline: "Open findings behind them",
		}),
		statRailItem(h, {
			eyebrow: "No evidence yet",
			value: String(framework.noEvidence),
			tone: framework.noEvidence > 0 ? "warn" : "neutral",
			subline: "A source could speak to them",
		}),
		...(framework.unknown > 0
			? [
					statRailItem(h, {
						eyebrow: "Unknown",
						value: String(framework.unknown),
						subline: "A source they need was not read",
					}),
				]
			: []),
		statRailItem(h, {
			eyebrow: "Outside what Maple can see",
			value: String(framework.notCovered),
			subline: "Policies, people and process",
		}),
	])

const findingLine = (h: H, finding: ComplianceFindingEvidence): Html =>
	hstack(h, { gap: "2", align: "center", className: "min-w-0" }, [
		securitySeverityBadge(
			h,
			finding.severity === "info" ? "informational" : finding.severity,
			"shrink-0",
		),
		typography(h, { size: "xs", truncate: true, as: "div", className: "min-w-0" }, [
			textLink(h, { href: evidenceHref(finding.link), tone: "inherit", className: "block truncate" }, [
				finding.title,
			]),
		]),
	])

const muted = (h: H, text: string): Html => typography(h, { size: "xs", tone: "muted", as: "div" }, [text])

/** What speaks for a control: its open findings, the checks it passed, and the setup behind it. */
const evidence = (h: H, control: ComplianceControlResult): ReadonlyArray<Html> => {
	if (control.status === "not_covered") return [muted(h, "Needs evidence from outside Maple")]
	const more = control.failingCount - control.failing.length
	return [
		...(control.status === "unknown"
			? [muted(h, `Not read this time: ${readSourcesLabel(control.unavailable)}`)]
			: []),
		...Arr.map(control.failing, (finding) => findingLine(h, finding)),
		...(more > 0 ? [muted(h, `and ${more} more open ${more === 1 ? "finding" : "findings"}`)] : []),
		...Arr.map(control.passed, (check) =>
			muted(h, `${check.securityControlId} passed on ${resourcesLabel(check.checks)}`),
		),
		...Arr.map(control.coverage, (entry) =>
			muted(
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

const controlRow = (h: H, control: ComplianceControlResult): Html => {
	const small = typographyClass({ size: "2xs", tone: "muted" })
	const phone = phoneEvidence(control)
	return tableRow(
		h,
		[
			tableCell(
				h,
				[typography(h, { size: "xs", mono: true, className: "whitespace-nowrap" }, [control.id])],
				"w-20 align-top",
			),
			tableCell(
				h,
				[
					vstack(h, { shrink: true }, [
						typography(h, { weight: "medium", truncate: true, as: "div" }, [control.name]),
						truncatedText(h, {
							text: control.description,
							tooltip: "overflow",
							className: small,
						}),
						...(phone === ""
							? []
							: [
									typography(h, { size: "2xs", tone: "muted", className: "sm:hidden" }, [
										phone,
									]),
								]),
					]),
				],
				"max-w-40 align-top sm:max-w-80",
			),
			tableCell(
				h,
				[
					badge(h, { variant: STATUS_BADGE[control.status] }, [
						h.span([h.Class("sm:hidden")], [STATUS_SHORT_LABEL[control.status]]),
						h.span([h.Class("hidden sm:inline")], [STATUS_LABEL[control.status]]),
					]),
				],
				"align-top sm:w-40",
			),
			tableCell(
				h,
				[vstack(h, { gap: "1", shrink: true }, evidence(h, control))],
				`max-w-96 align-top ${WIDE_COLUMN}`,
			),
		],
		undefined,
		[h.Key(control.id)],
	)
}

const controlsTable = (h: H, controls: Controls): Html =>
	table(h, { ariaLabel: `${controls.framework.name} controls` }, [
		tableHeader(h, [
			tableRow(h, [
				tableHead(h, ["Control"], "w-20"),
				tableHead(h, ["Requirement"]),
				tableHead(h, ["Status"], "sm:w-40"),
				tableHead(h, ["Evidence"], WIDE_COLUMN),
			]),
		]),
		tableBody(
			h,
			Arr.map(controls.controls, (control) => controlRow(h, control)),
		),
	])

const toolbar = (h: H, model: Model, controls: Controls): Html =>
	panelToolbar(h, [
		vstack(h, { grow: true, shrink: true }, [
			typography(h, { size: "sm", weight: "medium", as: "div" }, [controls.framework.name]),
			typography(h, { size: "2xs", tone: "muted", as: "div" }, [controls.framework.version]),
		]),
		...(model.exportState === "failed"
			? [typography(h, { size: "xs", tone: "error" }, ["Export failed. Try again."])]
			: []),
		button(
			h,
			{
				variant: "outline",
				size: "sm",
				isLoading: model.exportState === "exporting",
				attributes: [h.OnClick(Message.ClickedExport())],
			},
			[icon(h, "DownloadIcon"), "Export CSV"],
		),
	])

/** A source that could not be read: controls it feeds read unknown unless something fails them. */
const unreadNotice = (h: H, unavailable: Controls["unavailable"]): Html =>
	alert(h, { variant: "warn", size: "sm" }, [
		icon(h, "CircleWarningIcon"),
		alertTitle(h, ["Some sources couldn't be read"]),
		alertDescription(h, [
			`${readSourcesLabel(unavailable)} could not be read this time. Controls they feed show Unknown, unless an open finding from another source already fails them.`,
		]),
	])

/** CIS AWS with Security Hub on and no v3.0.0 result: why, and what to turn on. */
const cisNotice = (h: H, summary: Summary, controls: Controls): ReadonlyArray<Html> => {
	const note = CIS_EVIDENCE_NOTE[controls.cisEvidence]
	const securityHubOn = Arr.some(
		summary.coverage,
		(entry) => entry.key === "securityhub_enabled" && entry.present,
	)
	return controls.framework.id !== "cis_aws" || note === undefined || !securityHubOn
		? []
		: [
				alert(h, { variant: "info", size: "sm" }, [
					icon(h, "CircleInfoIcon"),
					alertTitle(h, ["Why CIS AWS shows no evidence yet"]),
					alertDescription(h, [note]),
				]),
			]
}

const nothingConnected = (h: H): Html =>
	alert(h, { variant: "info", size: "sm" }, [
		icon(h, "CircleInfoIcon"),
		alertTitle(h, ["No sources connected yet"]),
		alertDescription(h, [
			"Connect AWS or Google Cloud, a repository or a Fleet server from the rail. Controls gain evidence as their findings and checks arrive.",
		]),
	])

const missingLine = (h: H, summary: Summary): ReadonlyArray<Html> => {
	const missing = missingCoverageOf(summary)
	return missing.length === 0 || isNothingConnected(summary)
		? []
		: [
				typography(h, { size: "xs", tone: "muted", as: "p" }, [
					`More evidence once you: ${Arr.join(
						Arr.map(missing, (entry) => entry.label),
						"; ",
					)}.`,
				]),
			]
}

const loadedBody = (h: H, model: Model, summary: Summary, controls: Controls): ReadonlyArray<Html> => {
	const isRefetching = Keyed.isInFlight(model.controls)
	return [
		frameworkTabs(h, model, summary),
		typography(h, { size: "xs", tone: "muted", as: "p" }, [READINESS_NOTE]),
		...(isNothingConnected(summary) ? [nothingConnected(h)] : []),
		...(controls.unavailable.length === 0 ? [] : [unreadNotice(h, controls.unavailable)]),
		...cisNotice(h, summary, controls),
		readiness(h, controls.framework),
		panel(h, { className: "overflow-hidden" }, [
			toolbar(h, model, controls),
			vstack(h, { className: refreshingClass(isRefetching), attributes: [h.AriaBusy(isRefetching)] }, [
				controlsTable(h, controls),
			]),
		]),
		...missingLine(h, summary),
	]
}

export const view = Submodel.defineView<Model, Message, PageViewInputs>((model, inputs, h) => {
	const frame = (children: ReadonlyArray<Html>) =>
		securityLayout(h, { source: "compliance", ...securityRailFlags(inputs.context) }, children)
	const screen = screenOf(model)
	switch (screen._tag) {
		case "Loading":
			return frame([placeholderRows(h, 8)])
		case "Forbidden":
			return frame([forbidden(h)])
		case "Disabled":
			return frame([disabled(h)])
		case "Failed":
			return frame([
				errorState(h, {
					failure: screen.failure,
					title: "Couldn't load compliance readiness",
					onRetry: Message.ClickedRetry(),
				}),
			])
		case "Loaded":
			return frame(loadedBody(h, model, screen.summary, screen.controls))
	}
})
