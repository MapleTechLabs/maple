// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { DependencyLockfileStatus, DependencyScanLockfile } from "@maple/domain/dependency-scan"
import type {
	DependencyFindingView,
	DependencyScanRepository,
	DependencyScanSummary,
} from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { ROW_LINK_LIFT } from "@maple/views/kit/table.helpers"
import { WIDE_COLUMN } from "../sources"
import type { AdvisorySeverity } from "@maple/domain/package-advisories"
import {
	dependenciesHref,
	type Digest,
	isScanPending,
	openFindingsOf,
	openSeverityCounts,
	planSummaryOf,
	runningServicesOf,
	SEVERITY_LABEL,
	shortSha,
	upgradePlanOf,
} from "./derive"
import { SEVERITY_FILL } from "../../../kit/issue-severity"
import { DependenciesMessage as Message } from "./messages"
import type { ViewState as Model } from "./model"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { hstackClass, vstackClass } from "@maple/views/kit/stack.helpers"
import { Number as Num, Array as Arr, String as Str } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { RepositoryName } from "./parts"
import { RelativeTime } from "../../../kit/RelativeTime"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { Panel } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import {
	RowLink,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"

// The Repositories tab: each connected repository as a row, riskiest first: its latest scan, open
// findings by severity, the upgrades that clear them and what production runs. A row scopes the page.

type H = Html.H<Message>
type Clock = Readonly<{ nowMs: number; timeZone: string }>

/** Said when the scanner left no message of its own. */
const LOCKFILE_FALLBACK = {
	parsed: "",
	unsupported: "This lockfile format is not supported yet.",
	too_large: "Too large to scan.",
	failed: "Could not be read.",
	skipped: "Past the lockfiles a scan reads.",
} satisfies Record<DependencyLockfileStatus, string>

const LOCKFILE_STATUS_LABEL = {
	parsed: "Parsed",
	unsupported: "Unsupported",
	too_large: "Too large",
	failed: "Failed",
	skipped: "Skipped",
} satisfies Record<DependencyLockfileStatus, string>

export const lockfileIssue = (h: H, lockfile: DependencyScanLockfile) =>
	HStack(h, {
		align: "baseline",
		wrap: true,
		shrink: true,
		as: "li",
		className: "gap-x-2 gap-y-0.5 text-xs",
	})
		.key(lockfile.path)
		.children(
			Typography(h, { tone: "foreground", mono: true }).children(lockfile.path),
			Badge(h, { variant: lockfile.status === "failed" ? "crit" : "muted" }).children(
				LOCKFILE_STATUS_LABEL[lockfile.status],
			),
			h.span
				.class("min-w-0 text-muted-foreground wrap-anywhere")
				.children(lockfile.message ?? LOCKFILE_FALLBACK[lockfile.status]),
		)

/** What the scan's time stands for: a failed scan read nothing, so it is not "Scanned". */
const SCAN_SUMMARY_LABEL = {
	running: "Scan started",
	completed: "Scanned",
	failed: "Last attempt",
} satisfies Record<DependencyScanSummary["status"], string>

const dot = (h: H) => Typography(h, { tone: "faint" }).attr("aria-hidden", "true").children("·")

export const scanSummary = (h: H, scan: DependencyScanSummary, clock: Clock) =>
	h.span
		.class(
			cn("flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground", ROW_LINK_LIFT),
		)
		.children(
			SCAN_SUMMARY_LABEL[scan.status],
			RelativeTime(h, {
				value: scan.finishedAt ?? scan.startedAt,
				nowMs: clock.nowMs,
				timeZone: clock.timeZone,
				variant: "orDate",
			}),
			dot(h),
			Typography(h, { mono: true }).attr("title", scan.commitSha).children(shortSha(scan.commitSha)),
			dot(h),
			countLabel(scan.lockfiles.length, "lockfile"),
			dot(h),
			countLabel(scan.packageCount, "package"),
		)

export const scanButton = (h: H, model: Model, repository: DependencyScanRepository) => {
	const isRequesting = model.requestingScans.includes(repository.id)
	const isQueued = !isRequesting && isScanPending(model, repository.id)
	const isRunning = repository.latestScan?.status === "running"
	return Button(
		h,
		{
			variant: "outline",
			size: "sm",
			isLoading: isRequesting,
			isDisabled: isQueued || isRunning,
			className: ROW_LINK_LIFT,
		},
		[isQueued ? "Scan queued" : isRunning ? "Scanning" : "Scan now"],
	).on("click", Message.ClickedScanNow({ repositoryId: repository.id }))
}

export const scanState = (h: H, scan: DependencyScanSummary | null): View.Content<Message> | null =>
	scan === null
		? Badge(h, { variant: "muted" }).children("Not scanned yet")
		: scan.status === "failed"
			? Badge(h, { variant: "crit" }).children("Scan failed")
			: null

const muted = (h: H, text: string) => Typography(h, { size: "xs", tone: "muted" }).children(text)

/** An advisory's severity as a dot; an unrated one is grey, and null (nothing open) a hollow ring. */
export const advisoryDot = (h: H, severity: AdvisorySeverity | null, className?: string) =>
	StatusDot(h, {
		tone: "custom",
		size: "lg",
		className: cn(
			severity === null
				? "border border-foreground-subtle"
				: severity === "unknown"
					? "bg-muted-foreground"
					: SEVERITY_FILL[severity],
			className,
		),
	})

const RANKED = ["critical", "high", "medium", "low"] as const

/** Open findings by severity as dots and counts, the rows and the pane header read the same way. */
export const severityTally = (h: H, findings: ReadonlyArray<DependencyFindingView>) => {
	const counts = openSeverityCounts(findings)
	return h.span
		.class("grid grid-cols-2 gap-x-2.5 gap-y-1 text-xs tabular-nums sm:flex sm:items-center")
		.children(
			...Arr.map(RANKED, (severity) =>
				h.span
					.class(
						cn(
							hstackClass({ gap: "1.5", inline: true }),
							counts[severity] === 0 && "text-foreground-faint",
							ROW_LINK_LIFT,
						),
					)
					.attr("title", `${counts[severity]} ${Str.toLowerCase(SEVERITY_LABEL[severity])}`)
					.key(severity)
					.children(advisoryDot(h, severity), String(counts[severity])),
			),
			counts.unknown === 0
				? null
				: h.span
						.class("col-span-2 whitespace-nowrap font-sans text-muted-foreground")
						.key("unrated")
						.children(`+${counts.unknown} unrated`),
		)
}

/** How many bumps clear the open findings, and how many have no fix to bump to. */
const planCell = (h: H, findings: ReadonlyArray<DependencyFindingView>) => {
	const plan = planSummaryOf(upgradePlanOf(findings))
	if (plan.open === 0) return muted(h, "Nothing to fix")
	return VStack(h, { as: "span" }).children(
		Typography(h, { size: "sm", className: "whitespace-nowrap" }).children(
			plan.upgrades === 0
				? "No fix yet"
				: `${countLabel(plan.upgrades, "upgrade")} ${plan.upgrades === 1 ? "clears" : "clear"} ${plan.fixable}`,
		),
		plan.unfixed === 0 || plan.upgrades === 0 ? null : muted(h, `${plan.unfixed} with no fix yet`),
	)
}

const productionCell = (h: H, repository: DependencyScanRepository) => {
	const services = runningServicesOf(repository)
	const [first] = services
	return first === undefined
		? muted(h, "Not seen running")
		: h.span
				.class(cn("flex min-w-0 max-w-40 flex-col", ROW_LINK_LIFT))
				.attr("title", Arr.join(services, ", "))
				.children(
					Typography(h, { size: "sm", truncate: true }).children(first),
					services.length > 1
						? muted(h, `+${countLabel(Num.decrement(services.length), "service")}`)
						: null,
				)
}

const repositoryRow = (
	h: H,
	model: Model,
	repository: DependencyScanRepository,
	findings: ReadonlyArray<DependencyFindingView>,
	clock: Clock,
) => {
	const scan = repository.latestScan
	const issues = Arr.filter(scan?.lockfiles ?? [], (lockfile) => lockfile.status !== "parsed")
	const open = openFindingsOf(findings, repository.id)
	// Findings from an earlier scan still count; with none, say why the cells are empty.
	const emptyNote =
		open.length > 0 || scan?.status === "completed"
			? null
			: scan === null
				? "No scan yet"
				: scan.status === "running"
					? "Scanning"
					: "No completed scan"
	return TableRow(h)
		.key(repository.id)
		.children(
			TableCell(h, "whitespace-normal align-top sm:w-full").children(
				VStack(h, { gap: "1", shrink: true, className: "max-w-xl" }).children(
					HStack(h, {
						align: "center",
						wrap: true,
						shrink: true,
						as: "span",
						className: "gap-x-2 gap-y-0.5",
					}).children(
						Icon(h, "GithubIcon", {
							size: 14,
							className: "shrink-0 text-muted-foreground",
						}),
						RowLink(h, {
							href: dependenciesHref(repository.id),
							className: "min-w-0 text-sm font-medium",
						}).children(RepositoryName(h, repository.fullName)),
						Typography(h, {
							size: "xs",
							tone: "muted",
							mono: true,
							className: "shrink-0",
						}).children(repository.trackedBranch),
						h.a
							.class(
								cn(
									typographyClass({
										tone: "muted",
										hoverTone: "foreground",
										className: "shrink-0",
									}),
									ROW_LINK_LIFT,
								),
							)
							.attrs({
								href: repository.htmlUrl,
								target: "_blank",
								rel: "noopener noreferrer",
								"aria-label": `Open ${repository.fullName} on GitHub`,
							})
							.children(Icon(h, "ExternalLinkIcon", { size: 12 })),
					),
					scan === null
						? muted(h, "Scanned on the next push, or now.")
						: scanSummary(h, scan, clock),
					scan?.error === null || scan?.error === undefined
						? null
						: Typography(h, { size: "xs", tone: "error", as: "p" }).children(scan.error),
					issues.length === 0
						? null
						: h.ul
								.class(cn(vstackClass({ gap: "1" }), ROW_LINK_LIFT))
								.children(...Arr.map(issues, (lockfile) => lockfileIssue(h, lockfile))),
					h.div
						.class("flex flex-wrap items-center gap-2 pt-1 sm:hidden")
						.children(scanState(h, scan), scanButton(h, model, repository)),
				),
			),
			TableCell(h, "align-top").children(
				emptyNote === null ? severityTally(h, open) : muted(h, emptyNote),
			),
			TableCell(h, cn("align-top", WIDE_COLUMN)).children(
				emptyNote === null ? planCell(h, open) : muted(h, ""),
			),
			TableCell(h, "hidden md:table-cell align-top").children(productionCell(h, repository)),
			TableCell(h, cn("align-top text-right", WIDE_COLUMN)).children(
				HStack(h, { gap: "2", justify: "end" }).children(
					scanState(h, scan),
					scanButton(h, model, repository),
				),
			),
		)
}

/** Every repository riskiest first, with its latest scan and what it needs; a row scopes the page to it. */
export const repositoriesPanel = (h: H, model: Model, digest: Digest, clock: Clock) => {
	const shown = digest.ranked.slice(0, model.shownRows)
	const footer = ListFooter(h, {
		shown: shown.length,
		total: digest.ranked.length,
		noun: "repositories",
		singular: "repository",
		hasMore: shown.length < digest.ranked.length,
		onLoadMore: Message.ClickedShowMoreRows(),
	})
	return Panel(h, { className: "overflow-hidden" }).children(
		Table(h, { variant: "bare", ariaLabel: "Repositories" }).children(
			TableHeader(h).children(
				TableRow(h).children(
					TableHead(h, ["Repository"]),
					TableHead(h, ["Open"]),
					TableHead(h, ["Fix plan"], WIDE_COLUMN),
					TableHead(h, ["Running in"], "hidden md:table-cell"),
					TableHead(h, [h.span.class("sr-only").children("Scan")], cn("text-right", WIDE_COLUMN)),
				),
			),
			TableBody(h).children(
				...Arr.map(shown, (repository) =>
					repositoryRow(h, model, repository, digest.statsOf(repository.id).findings, clock),
				),
			),
		),
		footer,
	)
}
