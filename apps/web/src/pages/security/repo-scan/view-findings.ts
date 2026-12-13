// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The findings table (Effect UI): one row per secret or misconfiguration, worst first as the
 * server sorts them, under a status and a repository filter.
 */
import type { RepoScanFindingView, RepoScanRepository } from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { Badge } from "@maple/views/kit/Display"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { MiddleTruncate } from "@maple/views/kit/MiddleTruncate"
import { Pressable } from "@maple/views/kit/Pressable"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { VStack } from "@maple/views/kit/Stack"
import {
	LaneTableCell,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { emptyFrameClass } from "@maple/views/kit/empty.helpers"
import { clickableRowClass } from "@maple/views/kit/table.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import { ListToolbar } from "../../../kit/ListToolbar"
import { RelativeTime } from "../../../kit/RelativeTime"
import { RepositoryName } from "../kit/CodeParts"
import { SelectFilter, selectFilterItem } from "../../../kit/SelectFilter"
import { AdvisorySeverityBadge } from "../Parts"
import { ROOMY_COLUMN, WIDE_COLUMN } from "../sources"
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
import { RepoScanMessage as Msg, type StatusFilter } from "./messages"
import type { Clock, RepoScanView } from "./view-repositories"

type H = Html.H<Msg>

const Muted = (h: H, text: string, className?: string) =>
	Typography(h, { size: "xs", tone: "muted", className }).children(text)

const Toolbar = (
	h: H,
	view: RepoScanView,
	findings: ReadonlyArray<RepoScanFindingView>,
	repositories: ReadonlyArray<RepoScanRepository>,
) => {
	const kind = view.data.kind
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
	const repositoryId = repositoryFilterOf(view.data, view.model)
	return ListToolbar(h, {
		framed: true,
		trailing: [
			SelectFilter(h, {
				id: `security-${kind}-repository`,
				value: view.model.repository,
				entries: [
					selectFilterItem(ALL_REPOSITORIES, "All repositories"),
					...Arr.map(repositories, (repository) =>
						selectFilterItem(repository.id, repository.fullName),
					),
				],
				label: "Repository",
				renderValue: repositoryLabel,
				onPick: (value) => Msg.PickedRepository({ value }),
			}),
			SelectFilter(h, {
				id: `security-${kind}-status`,
				value: view.model.status,
				entries: Arr.map(STATUS_FILTERS, (status) =>
					selectFilterItem(
						status,
						`${STATUS_FILTER_LABEL[status]} (${filteredFindings(findings, status, repositoryId).length})`,
					),
				),
				label: "Status",
				renderValue: statusLabel,
				onPick: (value) => Msg.PickedStatus({ value }),
			}),
		],
	})
}

const TitleCell = (h: H, finding: RepoScanFindingView) =>
	Pressable(h, {
		className:
			"flex min-w-0 max-w-80 flex-col items-start text-left focus-visible:underline focus-visible:outline-none",
	})
		.on("click", Msg.ClickedFinding({ findingId: finding.id }))
		.children(
			Typography(h, { size: "sm", truncate: true })
				.attr("title", finding.title)
				.children(finding.title),
			Muted(
				h,
				finding.kind === "secret"
					? finding.ruleId
					: `${finding.ruleId} · ${finding.resourceType ?? "config"}`,
				typographyClass({ mono: true, truncate: true }),
			),
		)

const LocationCell = (h: H, finding: RepoScanFindingView, showRepository: boolean) =>
	VStack(h, { shrink: true, as: "span", className: "max-w-72" }).children(
		showRepository
			? Typography(h, { size: "sm", truncate: true })
					.attr("title", finding.repositoryFullName)
					.children(RepositoryName(h, finding.repositoryFullName))
			: null,
		MiddleTruncate(h, {
			text: locationOf(finding),
			tail: Num.ReducerMin.combine(28, locationOf(finding).length),
			mono: true,
			className: typographyClass({ size: "xs", tone: "muted" }),
		}),
		finding.kind === "misconfiguration" && finding.resource !== null
			? Muted(h, finding.resource, typographyClass({ mono: true, truncate: true }))
			: null,
	)

/** Secrets: the commit that added it and when; it stays in history after the file changes. */
const CommitCell = (h: H, finding: RepoScanFindingView, clock: Clock) =>
	finding.commitSha === null
		? Muted(h, "Unknown")
		: VStack(h, { as: "span" }).children(
				Typography(h, { size: "xs", mono: true })
					.attr("title", finding.commitSha)
					.children(shortSha(finding.commitSha)),
				finding.authoredAt === null
					? null
					: RelativeTime(h, {
							value: finding.authoredAt,
							nowMs: clock.nowMs,
							timeZone: clock.timeZone,
							variant: "orDate",
							className: typographyClass({ size: "xs", tone: "muted" }),
						}),
			)

const FindingRow = (h: H, view: RepoScanView, finding: RepoScanFindingView, showRepository: boolean) => {
	const isSelected = finding.id === view.model.selectedId
	return TableRow(h, clickableRowClass(isSelected))
		.key(finding.id)
		.on("click", Msg.ClickedFinding({ findingId: finding.id }))
		.children(
			LaneTableCell(h, isSelected, "w-24").children(
				VStack(h, { gap: "1", align: "start" }).children(
					AdvisorySeverityBadge(h, finding.severity),
					finding.status === "open"
						? null
						: Badge(h, { variant: "meta" }).children(STATUS_FILTER_LABEL[finding.status]),
				),
			),
			TableCell(h).children(TitleCell(h, finding)),
			TableCell(h, WIDE_COLUMN).children(LocationCell(h, finding, showRepository)),
			view.data.kind === "secret"
				? TableCell(h, WIDE_COLUMN).children(CommitCell(h, finding, view.clock))
				: null,
			TableCell(h, cn("whitespace-nowrap text-right", ROOMY_COLUMN)).children(
				RelativeTime(h, {
					value: finding.createdAt,
					nowMs: view.clock.nowMs,
					timeZone: view.clock.timeZone,
					variant: "orDate",
					className: typographyClass({ size: "xs", tone: "muted", className: "whitespace-nowrap" }),
				}),
			),
		)
}

const FindingsTable = (
	h: H,
	view: RepoScanView,
	rows: ReadonlyArray<RepoScanFindingView>,
	showRepository: boolean,
) => {
	const isSecret = view.data.kind === "secret"
	return Table(h, { ariaLabel: isSecret ? "Secrets" : "Misconfigurations" }).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, ["Severity"]),
				TableHead(h, [isSecret ? "Rule" : "Check"]),
				TableHead(h, ["Location"], WIDE_COLUMN),
				isSecret ? TableHead(h, ["Committed"], WIDE_COLUMN) : null,
				TableHead(h, ["First seen"], cn("text-right", ROOMY_COLUMN)),
			),
		),
		TableBody(h).children(...Arr.map(rows, (finding) => FindingRow(h, view, finding, showRepository))),
	)
}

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
const CleanState = (h: H, view: RepoScanView) =>
	Empty(h, "md:py-14").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "ShieldCheckIcon")),
			EmptyTitle(h).children(CLEAN[view.data.kind].title),
			EmptyDescription(h).children(CLEAN[view.data.kind].description),
		),
	)

/** Clean only when every repository's latest scan completed whole. */
const scannedEverything = (repositories: ReadonlyArray<RepoScanRepository>): boolean =>
	Arr.every(
		repositories,
		(repository) => repository.latestScan?.status === "completed" && repository.latestScan.error === null,
	)

export const FindingsSection = (
	h: H,
	view: RepoScanView,
	state: Readonly<{
		findings: ReadonlyArray<RepoScanFindingView>
		repositories: ReadonlyArray<RepoScanRepository>
	}>,
) => {
	const { findings, repositories } = state
	const kind = view.data.kind
	const status = statusFilterOf(view.model)
	const repositoryId = repositoryFilterOf(view.data, view.model)
	const rows = filteredFindings(findings, status, repositoryId)
	const noun = KIND_NOUN[kind]
	const footer = ListFooter(h, {
		shown: Num.ReducerMin.combine(rows.length, view.model.shownRows),
		total: rows.length,
		noun: noun.many,
		singular: noun.one,
		hasMore: rows.length > view.model.shownRows,
		onLoadMore: Msg.ClickedShowMoreRows(),
	})
	const content =
		rows.length > 0
			? FindingsTable(h, view, rows.slice(0, view.model.shownRows), repositoryId === null)
			: status === "open" && repositoryId === null && scannedEverything(repositories)
				? CleanState(h, view)
				: h.div.class("p-4").children(
						FilteredEmpty(h, {
							noun: noun.many,
							className: emptyFrameClass("dashed"),
							description:
								status === "all"
									? ""
									: `Showing ${Str.toLowerCase(STATUS_FILTER_LABEL[status])} ${noun.many} only.`,
						}),
					)
	return BorderedBox(h, { as: "section", overflow: "hidden", card: true })
		.attr("aria-label", kind === "secret" ? "Secrets" : "Misconfigurations")
		.children(Toolbar(h, view, findings, repositories), content, rows.length > 0 ? footer : null)
}
