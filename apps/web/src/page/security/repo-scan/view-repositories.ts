import type { RepoScanRepository, RepoScanSummary } from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { button } from "@maple/views/ui/button"
import { badge } from "@maple/views/ui/display"
import { icon } from "@maple/views/ui/icon"
import { panel } from "@maple/views/ui/panel"
import { table, tableBody, tableCell, tableHead, tableHeader, tableRow } from "@maple/views/ui/table"
import { textLink } from "@maple/views/ui/text-link"
import { typography } from "@maple/views/ui/typography"
import { hstack, vstack } from "@maple/views/ui/stack"
import { gatedControl } from "../../kit/session-grants"
import { relativeTime } from "../../kit/relative-time"
import { WIDE_COLUMN } from "../kit/layout"
import { repositoryName } from "../kit/parts"
import { isScanPending, KIND_NOUN, openCountOf, scanAvailableOf, secretCoverageOf, shortSha } from "./derive"
import { Message, type Model } from "./model"
import { Array as Arr } from "effect"

// The connected repositories, each with its latest scan, open findings of the tab's kind and Scan now.

type H = HtmlBuilder<Message>
type Clock = Readonly<{ nowMs: number; timeZone: string }>

const SCAN_LABEL = {
	running: "Scan started",
	completed: "Scanned",
	failed: "Last attempt",
} satisfies Record<RepoScanSummary["status"], string>

const muted = (h: H, text: string): Html => typography(h, { size: "xs", tone: "muted" }, [text])

/** When, at which commit, and for secrets whether the whole history or only new commits were read. */
const scanSummary = (h: H, model: Model, scan: RepoScanSummary, clock: Clock): Html =>
	hstack(h, { gap: "1.5", align: "center", wrap: true, shrink: true, as: "span", className: "text-xs" }, [
		typography(h, { tone: "muted" }, [SCAN_LABEL[scan.status]]),
		relativeTime(h, {
			value: scan.finishedAt ?? scan.startedAt,
			nowMs: clock.nowMs,
			timeZone: clock.timeZone,
			variant: "orDate",
			className: "text-muted-foreground",
		}),
		typography(h, { tone: "faint", attributes: [h.AriaHidden(true)] }, ["·"]),
		typography(h, { tone: "muted", mono: true, attributes: [h.Title(scan.commitSha)] }, [
			shortSha(scan.commitSha),
		]),
		...secretCoverage(h, model, scan),
	])

/** For secrets, how much history the scan read; one that left history unread shows as a warning. */
const secretCoverage = (h: H, model: Model, scan: RepoScanSummary): ReadonlyArray<Html> => {
	const coverage = model.kind === "secret" ? secretCoverageOf(scan) : null
	return coverage === null
		? []
		: [
				typography(h, { tone: "faint", attributes: [h.AriaHidden(true)] }, ["·"]),
				typography(h, { tone: coverage.isPartial ? "warning" : "muted" }, [coverage.label]),
			]
}

/** A failed scan's error, or a completed scan's note on what it left out. */
const scanNote = (h: H, scan: RepoScanSummary): ReadonlyArray<Html> =>
	scan.error === null
		? []
		: [
				typography(h, { size: "xs", tone: scan.status === "failed" ? "error" : "warning", as: "p" }, [
					scan.error,
				]),
			]

export const scanButton = (h: H, model: Model, repository: RepoScanRepository): Html => {
	const isRequesting = model.requestingScans.includes(repository.id)
	const isQueued = !isRequesting && isScanPending(model, repository.id)
	const isRunning = repository.latestScan?.status === "running"
	return gatedControl(h, model, "security:manage", (isLocked) =>
		button(
			h,
			{
				variant: "outline",
				size: "sm",
				isLoading: isRequesting,
				isDisabled: isLocked || isQueued || isRunning,
				attributes: [h.OnClick(Message.ClickedScanNow({ repositoryId: repository.id }))],
			},
			[isQueued ? "Scan queued" : isRunning ? "Scanning" : "Scan now"],
		),
	)
}

const openCell = (h: H, model: Model, repository: RepoScanRepository): Html => {
	const scan = repository.latestScan
	if (scan === null) return badge(h, { variant: "muted" }, ["Not scanned yet"])
	if (scan.status === "failed" && openCountOf(repository, model.kind) === 0)
		return badge(h, { variant: "crit" }, ["Scan failed"])
	const open = openCountOf(repository, model.kind)
	return open === 0
		? muted(h, `No open ${KIND_NOUN[model.kind].many}`)
		: typography(h, { size: "sm", numeric: true }, [countLabel(open, KIND_NOUN[model.kind].one)])
}

const repositoryRow = (h: H, model: Model, repository: RepoScanRepository, clock: Clock): Html => {
	const scan = repository.latestScan
	return tableRow(
		h,
		[
			tableCell(
				h,
				[
					vstack(h, { gap: "1", shrink: true, className: "max-w-xl" }, [
						hstack(h, { gap: "2", align: "center", wrap: true, shrink: true, as: "span" }, [
							icon(h, "GithubIcon", { size: 14, className: "shrink-0 text-muted-foreground" }),
							textLink(
								h,
								{
									href: repository.htmlUrl,
									size: "sm",
									weight: "medium",
									className: "min-w-0",
									attributes: [h.Target("_blank"), h.Rel("noopener noreferrer")],
								},
								[repositoryName(h, repository.fullName)],
							),
							typography(
								h,
								{
									size: "xs",
									tone: "muted",
									mono: true,
									className: "shrink-0",
									attributes: [h.Title("Tracked branch: the only branch scanned")],
								},
								[repository.trackedBranch],
							),
						]),
						scan === null
							? muted(h, "Scanned on the next push, or now.")
							: scanSummary(h, model, scan, clock),
						...(scan === null ? [] : scanNote(h, scan)),
						// Phones drop the scan column, so its button rides here.
						...(scanAvailableOf(model)
							? [
									hstack(h, { gap: "2", align: "center", className: "pt-1 sm:hidden" }, [
										scanButton(h, model, repository),
									]),
								]
							: []),
					]),
				],
				"whitespace-normal align-top sm:w-full",
			),
			tableCell(h, [openCell(h, model, repository)], "align-top whitespace-nowrap"),
			tableCell(
				h,
				// No sandbox on this deployment: a queued scan would never run, so there is no button.
				scanAvailableOf(model)
					? [hstack(h, { justify: "end" }, [scanButton(h, model, repository)])]
					: [],
				cn("align-top text-right", WIDE_COLUMN),
			),
		],
		undefined,
		[h.Key(repository.id)],
	)
}

export const repositoriesPanel = (
	h: H,
	model: Model,
	repositories: ReadonlyArray<RepoScanRepository>,
	clock: Clock,
): Html =>
	panel(h, { className: "overflow-hidden" }, [
		table(h, { variant: "bare", ariaLabel: "Repositories" }, [
			tableHeader(h, [
				tableRow(h, [
					tableHead(h, ["Repository"]),
					tableHead(h, ["Open"]),
					tableHead(
						h,
						[typography(h, { className: "sr-only" }, ["Scan"])],
						cn("text-right", WIDE_COLUMN),
					),
				]),
			]),
			tableBody(
				h,
				Arr.map(repositories, (repository) => repositoryRow(h, model, repository, clock)),
			),
		]),
	])
