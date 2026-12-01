import type { RepoScanFindingView, RepoScanRepository } from "@maple/domain/http"
import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { borderedBox } from "@maple/views/ui/bordered-box"
import { badge } from "@maple/views/ui/display"
import {
	empty,
	emptyDescription,
	emptyFrameClass,
	emptyHeader,
	emptyMedia,
	emptyTitle,
} from "@maple/views/ui/empty"
import { icon } from "@maple/views/ui/icon"
import { listFooter } from "@maple/views/ui/list-footer"
import { middleTruncate } from "@maple/views/ui/middle-truncate"
import { pressable } from "@maple/views/ui/pressable"
import { filteredEmpty } from "@maple/views/ui/signal-empty-state"
import {
	clickableRowClass,
	laneTableCell,
	table,
	tableBody,
	tableCell,
	tableHead,
	tableHeader,
	tableRow,
} from "@maple/views/ui/table"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { vstack } from "@maple/views/ui/stack"
import { Array as Arr, Option, String as Str } from "effect"
import { listToolbar } from "../../kit/list-toolbar"
import { relativeTime } from "../../kit/relative-time"
import { selectFilter, selectItem } from "../kit/select-filter"
import { ROOMY_COLUMN, WIDE_COLUMN } from "../kit/layout"
import { advisorySeverityBadge, repositoryName } from "../kit/parts"
import {
	ALL_REPOSITORIES,
	filteredFindings,
	KIND_NOUN,
	locationOf,
	repositoryFilterOf,
	shortSha,
	STATUS_FILTER_LABEL,
	STATUS_FILTERS,
	statusFilterOf,
} from "./derive"
import { Message, type Model, type StatusFilter } from "./model"

// The findings table: one row per secret or misconfiguration, worst first as the server sorts
// them, under a status and a repository filter.

type H = HtmlBuilder<Message>
type Clock = Readonly<{ nowMs: number; timeZone: string }>

const muted = (h: H, text: string, className?: string): Html =>
	typography(h, { size: "xs", tone: "muted", className }, [text])

const toolbar = (
	h: H,
	model: Model,
	findings: ReadonlyArray<RepoScanFindingView>,
	repositories: ReadonlyArray<RepoScanRepository>,
): Html => {
	const statusLabel = (value: string) =>
		STATUS_FILTER_LABEL[
			Option.getOrElse(
				Arr.findFirst(STATUS_FILTERS, (status) => status === value),
				(): StatusFilter => "open",
			)
		]
	const repositoryLabel = (value: string) =>
		Option.getOrElse(
			Option.map(
				Arr.findFirst(repositories, (repository) => repository.id === value),
				(repository) => repository.fullName,
			),
			() => "All",
		)
	return listToolbar(h, {
		framed: true,
		trailing: [
			selectFilter(
				h,
				model.repositorySelect,
				[
					selectItem(ALL_REPOSITORIES, "All repositories"),
					...Arr.map(repositories, (repository) => selectItem(repository.id, repository.fullName)),
				],
				"Repository",
				repositoryLabel,
				(message) => Message.GotRepositorySelectMessage({ message }),
			),
			selectFilter(
				h,
				model.statusSelect,
				Arr.map(STATUS_FILTERS, (status) =>
					selectItem(
						status,
						`${STATUS_FILTER_LABEL[status]} (${filteredFindings(findings, status, repositoryFilterOf(model)).length})`,
					),
				),
				"Status",
				statusLabel,
				(message) => Message.GotStatusSelectMessage({ message }),
			),
		],
	})
}

const titleCell = (h: H, finding: RepoScanFindingView): Html =>
	pressable(
		h,
		{
			className:
				"flex min-w-0 max-w-80 flex-col items-start text-left focus-visible:underline focus-visible:outline-none",
			attributes: [
				h.OnClick(Message.ClickedFinding({ findingId: finding.id }), { propagation: "Stop" }),
			],
		},
		[
			typography(h, { size: "sm", truncate: true, attributes: [h.Title(finding.title)] }, [
				finding.title,
			]),
			muted(
				h,
				finding.kind === "secret"
					? finding.ruleId
					: `${finding.ruleId} · ${finding.resourceType ?? "config"}`,
				typographyClass({ mono: true, truncate: true }),
			),
		],
	)

const locationCell = (h: H, finding: RepoScanFindingView, showRepository: boolean): Html =>
	vstack(h, { shrink: true, as: "span", className: "max-w-72" }, [
		...(showRepository
			? [
					typography(
						h,
						{ size: "sm", truncate: true, attributes: [h.Title(finding.repositoryFullName)] },
						[repositoryName(h, finding.repositoryFullName)],
					),
				]
			: []),
		middleTruncate(h, {
			text: locationOf(finding),
			tail: Math.min(28, locationOf(finding).length),
			mono: true,
			className: typographyClass({ size: "xs", tone: "muted" }),
		}),
		...(finding.kind === "misconfiguration" && finding.resource !== null
			? [muted(h, finding.resource, typographyClass({ mono: true, truncate: true }))]
			: []),
	])

/** Secrets: the commit that added it and when; it stays in history after the file changes. */
const commitCell = (h: H, finding: RepoScanFindingView, clock: Clock): Html =>
	finding.commitSha === null
		? muted(h, "Unknown")
		: vstack(h, { as: "span" }, [
				typography(h, { size: "xs", mono: true, attributes: [h.Title(finding.commitSha)] }, [
					shortSha(finding.commitSha),
				]),
				...(finding.authoredAt === null
					? []
					: [
							relativeTime(h, {
								value: finding.authoredAt,
								nowMs: clock.nowMs,
								timeZone: clock.timeZone,
								variant: "orDate",
								className: typographyClass({ size: "xs", tone: "muted" }),
							}),
						]),
			])

const findingRow = (
	h: H,
	model: Model,
	finding: RepoScanFindingView,
	clock: Clock,
	showRepository: boolean,
): Html =>
	tableRow(
		h,
		[
			laneTableCell(
				h,
				finding.id === model.selectedId,
				[
					vstack(h, { gap: "1", align: "start" }, [
						advisorySeverityBadge(h, finding.severity),
						...(finding.status === "open"
							? []
							: [badge(h, { variant: "meta" }, [STATUS_FILTER_LABEL[finding.status]])]),
					]),
				],
				"w-24",
			),
			tableCell(h, [titleCell(h, finding)]),
			tableCell(h, [locationCell(h, finding, showRepository)], WIDE_COLUMN),
			...(model.kind === "secret" ? [tableCell(h, [commitCell(h, finding, clock)], WIDE_COLUMN)] : []),
			tableCell(
				h,
				[
					relativeTime(h, {
						value: finding.createdAt,
						nowMs: clock.nowMs,
						timeZone: clock.timeZone,
						variant: "orDate",
						className: typographyClass({
							size: "xs",
							tone: "muted",
							className: "whitespace-nowrap",
						}),
					}),
				],
				cn("whitespace-nowrap text-right", ROOMY_COLUMN),
			),
		],
		clickableRowClass(finding.id === model.selectedId),
		[h.Key(finding.id), h.OnClick(Message.ClickedFinding({ findingId: finding.id }))],
	)

const findingsTable = (
	h: H,
	model: Model,
	rows: ReadonlyArray<RepoScanFindingView>,
	clock: Clock,
	showRepository: boolean,
): Html =>
	table(h, { ariaLabel: model.kind === "secret" ? "Secrets" : "Misconfigurations" }, [
		tableHeader(h, [
			tableRow(h, [
				tableHead(h, ["Severity"]),
				tableHead(h, [model.kind === "secret" ? "Rule" : "Check"]),
				tableHead(h, ["Location"], WIDE_COLUMN),
				...(model.kind === "secret" ? [tableHead(h, ["Committed"], WIDE_COLUMN)] : []),
				tableHead(h, ["First seen"], cn("text-right", ROOMY_COLUMN)),
			]),
		]),
		tableBody(
			h,
			Arr.map(rows, (finding) => findingRow(h, model, finding, clock, showRepository)),
		),
	])

const CLEAN = {
	secret: {
		title: "No secrets found",
		description:
			"The latest scans read every commit of your repositories' tracked branches. New commits are read on every push.",
	},
	misconfiguration: {
		title: "No misconfigurations found",
		description:
			"The latest scans checked the Terraform, CloudFormation, Kubernetes, Helm and Dockerfiles at each tracked branch's head.",
	},
} as const

/** Scanned and nothing open: a calm line, not an alarm. */
const cleanState = (h: H, model: Model): Html =>
	empty(
		h,
		[
			emptyHeader(h, [
				emptyMedia(h, { variant: "icon" }, [icon(h, "ShieldCheckIcon")]),
				emptyTitle(h, [CLEAN[model.kind].title]),
				emptyDescription(h, [CLEAN[model.kind].description]),
			]),
		],
		"md:py-14",
	)

/** Clean only when every repository's latest scan completed whole. */
const scannedEverything = (repositories: ReadonlyArray<RepoScanRepository>): boolean =>
	Arr.every(
		repositories,
		(repository) => repository.latestScan?.status === "completed" && repository.latestScan.error === null,
	)

export const findingsSection = (
	h: H,
	model: Model,
	state: Readonly<{
		findings: ReadonlyArray<RepoScanFindingView>
		repositories: ReadonlyArray<RepoScanRepository>
	}>,
	clock: Clock,
): Html => {
	const { findings, repositories } = state
	const status = statusFilterOf(model)
	const repositoryId = repositoryFilterOf(model)
	const rows = filteredFindings(findings, status, repositoryId)
	const noun = KIND_NOUN[model.kind]
	const footer = listFooter(h, {
		shown: Math.min(rows.length, model.shownRows),
		total: rows.length,
		noun: noun.many,
		singular: noun.one,
		hasMore: rows.length > model.shownRows,
		onLoadMore: Message.ClickedShowMoreRows(),
	})
	const content =
		rows.length > 0
			? findingsTable(h, model, rows.slice(0, model.shownRows), clock, repositoryId === null)
			: status === "open" && repositoryId === null && scannedEverything(repositories)
				? cleanState(h, model)
				: h.div(
						[h.Class("p-4")],
						[
							filteredEmpty(h, {
								noun: noun.many,
								className: emptyFrameClass("dashed"),
								description:
									status === "all"
										? ""
										: `Showing ${Str.toLowerCase(STATUS_FILTER_LABEL[status])} ${noun.many} only.`,
							}),
						],
					)
	return borderedBox(
		h,
		{
			as: "section",
			overflow: "hidden",
			card: true,
			attributes: [h.AriaLabel(model.kind === "secret" ? "Secrets" : "Misconfigurations")],
		},
		[
			toolbar(h, model, findings, repositories),
			content,
			...(rows.length > 0 && footer !== null ? [footer] : []),
		],
	)
}
