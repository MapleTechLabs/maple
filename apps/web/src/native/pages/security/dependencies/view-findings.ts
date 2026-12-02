// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type {
	DependencyFindingView,
	DependencyProductionCoverage,
	DependencyScanRepository,
} from "@maple/domain/http"
import { displayAdvisoryId } from "@maple/domain/package-advisories"
import { countLabel, formatRate } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { emptyFrameClass } from "@maple/views/ui/empty"
import { clickableRowClass } from "@maple/views/ui/table"
import { ListToolbar } from "../../../kit/ListToolbar"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { ROOMY_COLUMN, WIDE_COLUMN } from "../sources"
import {
	filteredFindings,
	RELATION_LABEL,
	repositoryFilterOf,
	STATUS_FILTER_LABEL,
	STATUS_FILTERS,
	statusFilterFrom,
} from "./derive"
import { DependenciesMessage as Message } from "./messages"
import type { ViewState as Model } from "./model"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr, String as Str, Option } from "effect"
import { AdvisorySeverityBadge } from "../Parts"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { RepositoryName } from "./parts"
import { RelativeTime } from "../../../kit/RelativeTime"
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
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

// The findings table: one row per advisory on a package in a lockfile, worst first as the server
// sorts them, under a status and a repository filter.

type H = Html.H<Message>
type Clock = Readonly<{ nowMs: number; timeZone: string }>

export const advisoryHref = (advisoryId: string): string =>
	`https://osv.dev/vulnerability/${encodeURIComponent(advisoryId)}`

export const advisoryLink = (h: H, finding: DependencyFindingView, className?: string) =>
	TextLink(h, {
		className: cn(typographyClass({ size: "xs", mono: true }), className),
		href: advisoryHref(finding.advisoryId),
	})
		.attrs({ target: "_blank", rel: "noopener noreferrer" })
		.on("click", Message.ClickedAdvisoryLink())
		.children(displayAdvisoryId({ id: finding.advisoryId, aliases: finding.aliases }))

export const versionsLabel = (finding: DependencyFindingView): string =>
	finding.versions.length === 0
		? finding.packageName
		: `${finding.packageName}@${Arr.join(finding.versions, ", ")}`

/** The status filter's element ids' stem. */
const STATUS_SELECT_ID = "security-dependency-status"

const toolbar = (h: H, model: Model, findings: ReadonlyArray<DependencyFindingView>) => {
	const entries: ReadonlyArray<SelectEntry> = Arr.map(STATUS_FILTERS, (status) => ({
		_tag: "Item",
		item: {
			value: status,
			label: `${STATUS_FILTER_LABEL[status]} (${filteredFindings(findings, status, repositoryFilterOf(model)).length})`,
		},
	}))
	return ListToolbar(h, {
		framed: true,
		trailing: [
			Select(h, {
				key: STATUS_SELECT_ID,
				props: { id: STATUS_SELECT_ID, value: model.statusFilter, entries },
				onEmit: { ChangedValue: ({ value }) => Message.PickedStatus({ value }) },
				view: (select) =>
					h.div.class("contents").children(
						...SelectView(h, select, {
							entries,
							size: "sm",
							className: "h-7 w-auto min-w-28 text-xs",
							renderValue: (value) => [
								Typography(h, { tone: "muted" }).children("Status "),
								STATUS_FILTER_LABEL[statusFilterFrom(value)],
							],
						}),
					),
			}),
		],
	})
}

const muted = (h: H, text: string, className?: string) =>
	Typography(h, { size: "xs", tone: "muted", className }).children(text)

export type ProductionScanState = "running" | "unscanned" | "failed"

/** Repositories whose running commits are not all scanned: one scanning, one with no scan yet, or one failed. */
export const productionScanStates = (
	repositories: ReadonlyArray<DependencyScanRepository>,
): ReadonlyMap<string, ProductionScanState> =>
	new Map(
		Arr.flatMap(repositories, (repository): ReadonlyArray<readonly [string, ProductionScanState]> => {
			const statuses = Arr.map(repository.runningCommits, (commit) => commit.scanStatus)
			if (statuses.includes("running")) return [[repository.id, "running"]]
			// No scan row: queued from this read, or past the per-read cap, so nothing claims it is running.
			if (statuses.includes(null)) return [[repository.id, "unscanned"]]
			return statuses.includes("failed") ? [[repository.id, "failed"]] : []
		}),
	)

/** Spans a finding's running services served over the last day. */
export const productionSpans = (finding: DependencyFindingView): number =>
	Arr.reduce(finding.production, 0, (sum, service) => sum + service.spanCount)

/**
 * What to say when no running service carries a package: a running commit not scanned yet may,
 * and "Not running" holds only when every running commit was read.
 */
export const notRunningLabel = (
	production: DependencyProductionCoverage,
	scan: ProductionScanState | undefined,
): string =>
	scan === "running"
		? "Scanning"
		: scan === "unscanned"
			? "Not scanned yet"
			: scan === "failed"
				? "Scan failed"
				: production.available && production.complete && production.linkedServices > 0
					? "Not running"
					: "Unknown"

/** The busiest service running the finding, and how many more; unknown without commit telemetry. */
const productionCell = (
	h: H,
	finding: DependencyFindingView,
	production: DependencyProductionCoverage,
	scans: ReadonlyMap<string, ProductionScanState>,
) => {
	const [busiest] = finding.production
	if (busiest === undefined) return muted(h, notRunningLabel(production, scans.get(finding.repositoryId)))
	const others = new Set(Arr.map(finding.production, (service) => service.serviceName)).size - 1
	return VStack(h, { shrink: true, as: "span", className: "max-w-48" }).children(
		Typography(h, { size: "sm", truncate: true })
			.attr("title", busiest.serviceName)
			.children(others > 0 ? `${busiest.serviceName} +${others}` : busiest.serviceName),
		muted(h, `${formatRate(productionSpans(finding))} spans/day`, "tabular-nums"),
	)
}

/**
 * Said when findings cannot be tied to what runs: no service reports the commit it was built from,
 * or none of those commits belongs to a connected repository.
 */
export const productionHint = (
	h: H,
	production: DependencyProductionCoverage,
): ReadonlyArray<View.Content<Message>> => {
	const text = !production.available
		? "Production traffic could not be read, so findings are ranked by severity alone."
		: production.runningServices === 0
			? "No service reports the commit it runs (vcs.ref.head.revision), so findings cannot be tied to production. Set it to rank them by traffic."
			: production.linkedServices === 0
				? "The commits your services run are not in a connected repository's tracked branch, so findings cannot be tied to production."
				: null
	return text === null
		? []
		: [h.p.class("border-b bg-surface-sunken px-4 py-2 text-xs text-muted-foreground").children(text)]
}

const findingRow = (
	h: H,
	finding: DependencyFindingView,
	isSelected: boolean,
	clock: Clock,
	production: DependencyProductionCoverage,
	scans: ReadonlyMap<string, ProductionScanState>,
	showRepository: boolean,
) => {
	const open = Message.ClickedFinding({ findingId: finding.id })
	return TableRow(h, clickableRowClass(isSelected))
		.key(finding.id)
		.on("click", open)
		.children(
			LaneTableCell(h, isSelected, "w-24").children(
				VStack(h, { gap: "1", align: "start" }).children(
					AdvisorySeverityBadge(h, finding.severity),
					finding.status === "open"
						? null
						: Badge(h, { variant: "meta" }).children(STATUS_FILTER_LABEL[finding.status]),
				),
			),
			TableCell(h).children(
				Pressable(h, {
					className:
						"flex min-w-0 max-w-72 flex-col items-start text-left focus-visible:underline focus-visible:outline-none",
				})
					.on("click", open)
					.children(
						Typography(h, { size: "sm", mono: true, truncate: true })
							.attr("title", versionsLabel(finding))
							.children(finding.packageName),
						muted(
							h,
							`${finding.ecosystem} · ${Arr.join(finding.versions, ", ")}`,
							typographyClass({ mono: true, truncate: true }),
						),
					),
			),
			TableCell(h, WIDE_COLUMN).children(advisoryLink(h, finding)),
			TableCell(h, WIDE_COLUMN).children(productionCell(h, finding, production, scans)),
			TableCell(h).children(
				finding.fixedIn === null
					? muted(h, "No fix yet")
					: Typography(h, { size: "xs", mono: true }).children(finding.fixedIn),
			),
			TableCell(h, ROOMY_COLUMN).children(muted(h, RELATION_LABEL[finding.relation])),
			TableCell(h, "hidden lg:table-cell").children(
				VStack(h, { shrink: true, as: "span", className: "max-w-64" }).children(
					showRepository
						? Typography(h, { size: "sm", truncate: true })
								.attr("title", finding.repositoryFullName)
								.children(RepositoryName(h, finding.repositoryFullName))
						: null,
					MiddleTruncate(h, {
						text: finding.lockfilePath,
						tail: Math.min(24, finding.lockfilePath.length),
						mono: true,
						className: typographyClass({ size: "xs", tone: "muted" }),
					}),
				),
			),
			TableCell(h, cn("whitespace-nowrap text-right", ROOMY_COLUMN)).children(
				RelativeTime(h, {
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
			),
		)
}

const findingsTable = (
	h: H,
	rows: ReadonlyArray<DependencyFindingView>,
	selectedId: string | null,
	clock: Clock,
	production: DependencyProductionCoverage,
	scans: ReadonlyMap<string, ProductionScanState>,
	showRepository: boolean,
) =>
	Table(h, { ariaLabel: "Vulnerable packages" }).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, ["Severity"]),
				TableHead(h, ["Package"]),
				TableHead(h, ["Advisory"], WIDE_COLUMN),
				TableHead(h, ["In production"], WIDE_COLUMN),
				TableHead(h, ["Fixed in"]),
				TableHead(h, ["Relation"], ROOMY_COLUMN),
				TableHead(h, [showRepository ? "Location" : "Lockfile"], "hidden lg:table-cell"),
				TableHead(h, ["First seen"], cn("text-right", ROOMY_COLUMN)),
			),
		),
		TableBody(h).children(
			...Arr.map(rows, (finding) =>
				findingRow(h, finding, finding.id === selectedId, clock, production, scans, showRepository),
			),
		),
	)

const packagesChecked = (repositories: ReadonlyArray<DependencyScanRepository>): number =>
	Arr.reduce(repositories, 0, (sum, repository) => sum + (repository.latestScan?.packageCount ?? 0))

/** A repository is only clean when its latest scan completed whole and read every lockfile it found. */
export const readEverything = (repository: DependencyScanRepository): boolean =>
	repository.latestScan?.status === "completed" &&
	repository.latestScan.error === null &&
	Arr.every(repository.latestScan.lockfiles, (lockfile) => lockfile.status === "parsed")

/** Scanned and nothing open: a calm line, not an alarm. */
export const cleanState = (h: H, repositories: ReadonlyArray<DependencyScanRepository>) =>
	Empty(h, "md:py-14").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "ShieldCheckIcon")),
			EmptyTitle(h).children("No known vulnerable packages"),
			EmptyDescription(h).children(
				`The latest scans checked ${countLabel(packagesChecked(repositories), "package")} against OSV.dev. New advisories are matched on every scan.`,
			),
		),
	)

export const findingsSection = (
	h: H,
	model: Model,
	state: Readonly<{
		findings: ReadonlyArray<DependencyFindingView>
		repositories: ReadonlyArray<DependencyScanRepository>
		production: DependencyProductionCoverage
	}>,
	clock: Clock,
) => {
	const { findings, repositories, production } = state
	const status = model.statusFilter
	const repositoryId = repositoryFilterOf(model)
	const rows = filteredFindings(findings, status, repositoryId)
	const footer = ListFooter(h, {
		shown: Math.min(rows.length, model.shownRows),
		total: rows.length,
		noun: "findings",
		hasMore: rows.length > model.shownRows,
		onLoadMore: Message.ClickedShowMoreRows(),
	})
	const content =
		rows.length > 0
			? findingsTable(
					h,
					rows.slice(0, model.shownRows),
					model.selectedId,
					clock,
					production,
					productionScanStates(repositories),
					repositoryId === null,
				)
			: // Clean only when every repository's latest scan read its lockfiles; a failed or missing one is not a clean bill.
				status === "open" && repositoryId === null && Arr.every(repositories, readEverything)
				? cleanState(h, repositories)
				: h.div.class("p-4").children(
						FilteredEmpty(h, {
							noun: "findings",
							className: emptyFrameClass("dashed"),
							description:
								status === "all"
									? ""
									: `Showing ${Str.toLowerCase(STATUS_FILTER_LABEL[status])} findings only.`,
						}),
					)
	return BorderedBox(h, { as: "section", overflow: "hidden", card: true })
		.attr("aria-label", "Vulnerable packages")
		.children(
			toolbar(h, model, findings),
			...productionHint(h, production),
			content,
			rows.length > 0 ? footer : null,
		)
}
