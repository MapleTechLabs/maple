// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type {
	DependencyFindingView,
	DependencyProductionCoverage,
	DependencyScanRepository,
} from "@maple/domain/http"
import { displayAdvisoryId } from "@maple/domain/package-advisories"
import { countLabel, formatRate } from "@maple/ui/lib/format"
import { WIDE_COLUMN } from "../sources"
import { digestOf, planSummaryOf, RELATION_LABEL, type UpgradeStep, upgradePlanOf } from "./derive"
import { DependenciesMessage as Message } from "./messages"
import type { ViewState as Model } from "./model"
import { findingsSection, notRunningLabel, productionScanStates, readEverything } from "./view-findings"
import { paneTabs, scopeSwitcher } from "./view-pane"
import { lockfileIssue, scanButton, scanState, scanSummary, severityTally } from "./view-repositories"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { Number as Num, Array as Arr } from "effect"
import { AdvisorySeverityBadge } from "../Parts"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { MiddleTruncate } from "@maple/views/kit/MiddleTruncate"
import { Panel } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

// One repository's pane: its latest scan, then its open findings as the package bumps that clear
// them (the first to make on top) or as the advisories table.

type H = Html.H<Message>
type Clock = Readonly<{ nowMs: number; timeZone: string }>

const muted = (h: H, text: string, className?: string) =>
	Typography(h, { size: "xs", tone: "muted", className }).children(text)

const advisoryNames = (findings: ReadonlyArray<DependencyFindingView>): string =>
	Arr.join(
		Arr.map(findings, (finding) =>
			displayAdvisoryId({ id: finding.advisoryId, aliases: finding.aliases }),
		),
		", ",
	)

const bumpCell = (h: H, step: UpgradeStep) =>
	VStack(h, { gap: "0", shrink: true, as: "span", className: "max-w-72" }).children(
		Typography(h, { size: "sm", mono: true, truncate: true })
			.attr("title", step.packageName)
			.children(step.packageName),
		HStack(h, { gap: "1.5", shrink: true, as: "span" }).children(
			Typography(h, { size: "xs", mono: true, tone: "muted", truncate: true })
				.attr("title", Arr.join(step.installed, ", "))
				.children(Arr.join(step.installed, ", ")),
			...(step.target === null
				? []
				: [
						Typography(h, { size: "xs", tone: "faint" })
							.attr("aria-hidden", "true")
							.children("→"),
						Typography(h, {
							size: "xs",
							mono: true,
							tone: "foreground",
							className: "shrink-0",
						}).children(step.target),
					]),
		),
	)

const clearsCell = (h: H, step: UpgradeStep) =>
	VStack(h, { gap: "0", as: "span" }).children(
		Typography(h, { size: "sm", className: "whitespace-nowrap" })
			.attr("title", advisoryNames(step.fixes))
			.children(
				step.target === null ? "No fix yet" : countLabel(step.fixes.length, "advisory", "advisories"),
			),
		...(step.unfixed.length === 0 || step.target === null
			? []
			: [muted(h, `${step.unfixed.length} with no fix yet`)]),
	)

const runningCell = (h: H, step: UpgradeStep, notRunning: string) => {
	const [busiest] = step.services
	return busiest === undefined
		? muted(h, notRunning)
		: VStack(h, { gap: "0", shrink: true, as: "span", className: "max-w-48" })
				.attr("title", Arr.join(step.services, ", "))
				.children(
					Typography(h, { size: "sm", truncate: true }).children(
						step.services.length > 1
							? `${busiest} +${Num.decrement(step.services.length)}`
							: busiest,
					),
					muted(h, `${formatRate(step.productionSpans)} spans/day`, "tabular-nums"),
				)
}

/** The bump's package, a toggle that lists the advisories it clears under the row. */
const bumpToggle = (h: H, step: UpgradeStep, isExpanded: boolean) =>
	Pressable(h, { className: "flex min-w-0 items-center gap-2 text-left" })
		.attr("aria-expanded", isExpanded ? "true" : "false")
		.on("click", Message.ClickedPackage({ key: step.key }))
		.children(
			Icon(h, isExpanded ? "ChevronDownIcon" : "ChevronRightIcon", {
				size: 12,
				className: "shrink-0 text-muted-foreground",
			}),
			bumpCell(h, step),
		)

/**
 * The advisories a bump clears, then the ones with no fix yet; each opens its finding's sheet. The
 * list is zero-width at minimum full-width, so a long summary truncates instead of widening the table.
 */
const stepAdvisories = (h: H, step: UpgradeStep) =>
	TableRow(h)
		.key(`${step.key}/advisories`)
		.children(
			TableCell(h, "bg-surface-sunken whitespace-normal")
				.attr("colspan", "6")
				.children(
					VStack(h, { gap: "0.5", as: "ul", className: "w-0 min-w-full py-1 pl-28" }).children(
						...Arr.map([...step.fixes, ...step.unfixed], (finding) =>
							h.li.key(finding.id).children(
								Pressable(h, {
									className:
										"flex w-full min-w-0 items-center gap-3 rounded-sm px-2 py-1 text-left text-xs hover:bg-surface-sunken active:bg-surface-sunken",
								})
									.on("click", Message.ClickedFinding({ findingId: finding.id }))
									.children(
										h.span
											.class("w-20 shrink-0")
											.children(AdvisorySeverityBadge(h, finding.severity)),
										Typography(h, { mono: true, className: "w-44 shrink-0" }).children(
											displayAdvisoryId({
												id: finding.advisoryId,
												aliases: finding.aliases,
											}),
										),
										Typography(h, {
											tone: "muted",
											truncate: true,
											className: "min-w-0 flex-1",
										}).children(finding.summary),
										Typography(h, {
											tone: "muted",
											mono: true,
											className: "shrink-0",
										}).children(
											finding.fixedIn === null
												? "No fix yet"
												: `Fixed in ${finding.fixedIn}`,
										),
									),
							),
						),
					),
				),
		)

const stepRow = (h: H, step: UpgradeStep, notRunning: string, isExpanded: boolean) =>
	TableRow(h)
		.key(step.key)
		.children(
			TableCell(h, "w-24").children(AdvisorySeverityBadge(h, step.severity)),
			TableCell(h).children(bumpToggle(h, step, isExpanded)),
			TableCell(h, WIDE_COLUMN).children(clearsCell(h, step)),
			TableCell(h, WIDE_COLUMN).children(runningCell(h, step, notRunning)),
			TableCell(h, "hidden md:table-cell").children(muted(h, RELATION_LABEL[step.relation])),
			TableCell(h, "hidden lg:table-cell").children(
				VStack(h, { shrink: true, as: "span", className: "max-w-56" })
					.attr("title", Arr.join(step.lockfiles, "\n"))
					.children(
						MiddleTruncate(h, {
							text: step.lockfiles[0] ?? "",
							tail: Num.ReducerMin.combine(24, step.lockfiles[0]?.length ?? 0),
							mono: true,
							className: typographyClass({ size: "xs", tone: "muted" }),
						}),
						step.lockfiles.length > 1
							? muted(h, `+${countLabel(Num.decrement(step.lockfiles.length), "lockfile")}`)
							: null,
					),
			),
		)

/** "3 upgrades clear 5 of 6 open advisories": the plan before its rows. */
const planLine = (plan: ReadonlyArray<UpgradeStep>): string => {
	const summary = planSummaryOf(plan)
	const clears =
		summary.upgrades === 0
			? `None of ${countLabel(summary.open, "open advisory", "open advisories")} has a fixed version yet.`
			: `${countLabel(summary.upgrades, "upgrade")} ${summary.upgrades === 1 ? "clears" : "clear"} ${summary.fixable} of ${countLabel(summary.open, "open advisory", "open advisories")}.`
	if (summary.upgrades === 0 || summary.unfixed === 0) return clears
	return `${clears} ${summary.unfixed} still ${summary.unfixed === 1 ? "waits" : "wait"} on a fix upstream.`
}

/** Clean only when the latest scan read every lockfile; an empty plan says no more than what was read. */
const emptyPlanLine = (repository: DependencyScanRepository): string =>
	repository.latestScan === null
		? "Not scanned yet, so there is nothing to plan."
		: readEverything(repository)
			? "No open advisories in this repository's latest scan"
			: "No open advisories in what the latest scan could read"

const planPanel = (
	h: H,
	model: Model,
	repository: DependencyScanRepository,
	plan: ReadonlyArray<UpgradeStep>,
	notRunning: string,
) =>
	Panel(h, { className: "overflow-hidden" }).children(
		...(plan.length === 0
			? [EmptyMessage(h).children(emptyPlanLine(repository))]
			: [
					Typography(h, {
						size: "xs",
						tone: "muted",
						as: "p",
						className: stripClass("head"),
					}).children(planLine(plan)),
					Table(h, {
						variant: "bare",
						ariaLabel: `Upgrade plan for ${repository.fullName}`,
					}).children(
						TableHeader(h).children(
							TableRow(h).children(
								TableHead(h, ["Worst"]),
								TableHead(h, ["Upgrade"]),
								TableHead(h, ["Clears"], WIDE_COLUMN),
								TableHead(h, ["Running in"], WIDE_COLUMN),
								TableHead(h, ["Relation"], "hidden md:table-cell"),
								TableHead(h, ["Lockfile"], "hidden lg:table-cell"),
							),
						),
						TableBody(h).children(
							...Arr.flatMap(plan, (step) => {
								const isExpanded = model.expandedPackages.includes(step.key)
								return [
									stepRow(h, step, notRunning, isExpanded),
									...(isExpanded ? [stepAdvisories(h, step)] : []),
								]
							}),
						),
					),
				]),
	)

/** Beside the switcher: the tracked branch, the GitHub link and Scan now. */
const repositoryActions = (
	h: H,
	model: Model,
	repository: DependencyScanRepository,
): ReadonlyArray<View.Content<Message>> => [
	Typography(h, { size: "xs", tone: "muted", mono: true, className: "shrink-0" }).children(
		repository.trackedBranch,
	),
	TextLink(h, { tone: "muted", href: repository.htmlUrl })
		.attrs({
			target: "_blank",
			rel: "noopener noreferrer",
			"aria-label": `Open ${repository.fullName} on GitHub`,
		})
		.children(Icon(h, "GithubIcon", { size: 14 })),
	HStack(h, { gap: "2", grow: true, justify: "end" }).children(
		scanState(h, repository.latestScan),
		scanButton(h, model, repository),
	),
]

/** What the latest scan read, and what kept it from reading everything. */
const scanDetail = (h: H, repository: DependencyScanRepository, clock: Clock) => {
	const scan = repository.latestScan
	const issues = Arr.filter(scan?.lockfiles ?? [], (lockfile) => lockfile.status !== "parsed")
	return VStack(h, { gap: "1.5" }).children(
		scan === null ? muted(h, "Scanned on the next push, or now.") : scanSummary(h, scan, clock),
		...(scan?.error === null || scan?.error === undefined
			? []
			: [Typography(h, { size: "xs", tone: "error", as: "p" }).children(scan.error)]),
		...(issues.length === 0
			? []
			: [
					VStack(h, { gap: "1", as: "ul" }).children(
						...Arr.map(issues, (lockfile) => lockfileIssue(h, lockfile)),
					),
				]),
	)
}

/** One repository: its scan, its open findings by severity, then its upgrade plan or advisories. */
export const repositoryPane = (
	h: H,
	model: Model,
	state: Readonly<{
		repository: DependencyScanRepository
		repositories: ReadonlyArray<DependencyScanRepository>
		findings: ReadonlyArray<DependencyFindingView>
		production: DependencyProductionCoverage
	}>,
	clock: Clock,
): ReadonlyArray<View.Content<Message>> => {
	const { repository, production } = state
	const digest = digestOf(state.repositories, state.findings)
	const own = digest.statsOf(repository.id).findings
	const plan = upgradePlanOf(own)
	const notRunning = notRunningLabel(production, productionScanStates([repository]).get(repository.id))
	return [
		scopeSwitcher(h, model, digest, repositoryActions(h, model, repository)),
		scanDetail(h, repository, clock),
		severityTally(h, own),
		paneTabs(h, repository.id, model.pane, {
			summary: { label: "Upgrade plan", count: planSummaryOf(plan).upgrades },
			repositories: null,
			advisories: planSummaryOf(plan).open,
		}),
		model.pane === "summary"
			? planPanel(h, model, repository, plan, notRunning)
			: findingsSection(h, model, state, clock),
	]
}
