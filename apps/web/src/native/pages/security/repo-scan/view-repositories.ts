// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The connected repositories (Effect UI), each with its latest scan, open findings of the page's kind and Scan now. */
import type { RepoScanRepository, RepoScanSummary } from "@maple/domain/http"
import type * as Policy from "@maple/domain/policy"
import type { Html } from "@effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { GatedControl } from "../../../kit/GatedControl"
import { RelativeTime } from "../../../kit/RelativeTime"
import { RepositoryName } from "../kit/CodeParts"
import { WIDE_COLUMN } from "../sources"
import {
	isScanPending,
	KIND_NOUN,
	openCountOf,
	type RepoScanData,
	scanAvailableOf,
	secretCoverageOf,
	shortSha,
} from "./derive"
import { RepoScanMessage as Msg, type RepoScanModel } from "./messages"

type H = Html.H<Msg>

export type Clock = Readonly<{ nowMs: number; timeZone: string }>

/** What every part of the page reads: the queries, the Model, the viewer and the clock. */
export type RepoScanView = Readonly<{
	data: RepoScanData
	model: RepoScanModel
	grants: ReadonlyArray<Policy.Permission>
	clock: Clock
}>

const SCAN_LABEL = {
	running: "Scan started",
	completed: "Scanned",
	failed: "Last attempt",
} satisfies Record<RepoScanSummary["status"], string>

const Muted = (h: H, text: string) => Typography(h, { size: "xs", tone: "muted" }).children(text)

const Dot = (h: H) => Typography(h, { tone: "faint" }).attr("aria-hidden", "true").children("·")

/** For secrets, how much history the scan read; one that left history unread shows as a warning. */
const SecretCoverage = (h: H, view: RepoScanView, scan: RepoScanSummary) => {
	const coverage = view.data.kind === "secret" ? secretCoverageOf(scan) : null
	return coverage === null
		? []
		: [Dot(h), Typography(h, { tone: coverage.isPartial ? "warning" : "muted" }).children(coverage.label)]
}

/** When, at which commit, and for secrets whether the whole history or only new commits were read. */
const ScanSummary = (h: H, view: RepoScanView, scan: RepoScanSummary) =>
	HStack(h, {
		gap: "1.5",
		align: "center",
		wrap: true,
		shrink: true,
		as: "span",
		className: "text-xs",
	}).children(
		Typography(h, { tone: "muted" }).children(SCAN_LABEL[scan.status]),
		RelativeTime(h, {
			value: scan.finishedAt ?? scan.startedAt,
			nowMs: view.clock.nowMs,
			timeZone: view.clock.timeZone,
			variant: "orDate",
			className: "text-muted-foreground",
		}),
		Dot(h),
		Typography(h, { tone: "muted", mono: true })
			.attr("title", scan.commitSha)
			.children(shortSha(scan.commitSha)),
		...SecretCoverage(h, view, scan),
	)

/** A failed scan's error, or a completed scan's note on what it left out. */
const ScanNote = (h: H, scan: RepoScanSummary) =>
	scan.error === null
		? []
		: [
				Typography(h, {
					size: "xs",
					tone: scan.status === "failed" ? "error" : "warning",
					as: "p",
				}).children(scan.error),
			]

export const ScanButton = (h: H, view: RepoScanView, repository: RepoScanRepository) => {
	const isRequesting = Arr.contains(view.model.requestingScans, repository.id)
	const isQueued = !isRequesting && isScanPending(view.model, repository.id)
	const isRunning = repository.latestScan?.status === "running"
	return GatedControl(h, view, "security:manage", (isLocked) =>
		Button(
			h,
			{
				variant: "outline",
				size: "sm",
				isLoading: isRequesting,
				isDisabled: isLocked || isQueued || isRunning,
			},
			[isQueued ? "Scan queued" : isRunning ? "Scanning" : "Scan now"],
		).on("click", Msg.ClickedScanNow({ repositoryId: repository.id })),
	)
}

const OpenCell = (h: H, view: RepoScanView, repository: RepoScanRepository) => {
	const kind = view.data.kind
	const scan = repository.latestScan
	if (scan === null) return Badge(h, { variant: "muted" }).children("Not scanned yet")
	const open = openCountOf(repository, kind)
	if (scan.status === "failed" && open === 0) return Badge(h, { variant: "crit" }).children("Scan failed")
	return open === 0
		? Muted(h, `No open ${KIND_NOUN[kind].many}`)
		: Typography(h, { size: "sm", numeric: true }).children(countLabel(open, KIND_NOUN[kind].one))
}

const RepositoryRow = (h: H, view: RepoScanView, repository: RepoScanRepository) => {
	const scan = repository.latestScan
	const canScan = scanAvailableOf(view.data)
	return TableRow(h)
		.key(repository.id)
		.children(
			TableCell(h, "whitespace-normal align-top sm:w-full").children(
				VStack(h, { gap: "1", shrink: true, className: "max-w-xl" }).children(
					HStack(h, { gap: "2", align: "center", wrap: true, shrink: true, as: "span" }).children(
						Icon(h, "GithubIcon", { size: 14, className: "shrink-0 text-muted-foreground" }),
						TextLink(h, {
							href: repository.htmlUrl,
							size: "sm",
							weight: "medium",
							className: "min-w-0",
						})
							.attrs({ target: "_blank", rel: "noopener noreferrer" })
							.children(RepositoryName(h, repository.fullName)),
						Typography(h, { size: "xs", tone: "muted", mono: true, className: "shrink-0" })
							.attr("title", "Tracked branch: the only branch scanned")
							.children(repository.trackedBranch),
					),
					scan === null
						? Muted(h, "Scanned on the next push, or now.")
						: ScanSummary(h, view, scan),
					...(scan === null ? [] : ScanNote(h, scan)),
					// Phones drop the scan column, so its button rides here.
					canScan
						? HStack(h, { gap: "2", align: "center", className: "pt-1 sm:hidden" }).children(
								ScanButton(h, view, repository),
							)
						: null,
				),
			),
			TableCell(h, "align-top whitespace-nowrap").children(OpenCell(h, view, repository)),
			// No sandbox on this deployment: a queued scan would never run, so there is no button.
			TableCell(h, cn("align-top text-right", WIDE_COLUMN)).children(
				canScan ? HStack(h, { justify: "end" }).children(ScanButton(h, view, repository)) : null,
			),
		)
}

export const RepositoriesPanel = (
	h: H,
	view: RepoScanView,
	repositories: ReadonlyArray<RepoScanRepository>,
) =>
	Panel(h, { className: "overflow-hidden" }).children(
		Table(h, { variant: "bare", ariaLabel: "Repositories" }).children(
			TableHeader(h).children(
				TableRow(h).children(
					TableHead(h, ["Repository"]),
					TableHead(h, ["Open"]),
					TableHead(
						h,
						[Typography(h, { className: "sr-only" }).children("Scan")],
						cn("text-right", WIDE_COLUMN),
					),
				),
			),
			TableBody(h).children(
				...Arr.map(repositories, (repository) => RepositoryRow(h, view, repository)),
			),
		),
	)
