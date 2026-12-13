// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type {
	DependencyFindingView,
	DependencyProductionCoverage,
	DependencyScanRepository,
} from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { stripClass } from "@maple/views/kit/rule.helpers"
import {
	dependenciesHref,
	type Digest,
	digestOf,
	EXPANSION_ROWS,
	MATRIX_COLUMNS,
	type PackageRow,
	SEVERITY_LABEL,
	scannedCount,
	type UpgradeStep,
} from "./derive"
import { DependenciesMessage as Message } from "./messages"
import type { ViewState as Model } from "./model"
import { cleanState, findingsSection, productionHint, readEverything } from "./view-findings"
import { paneTabs, scopeSwitcher } from "./view-pane"
import { advisoryDot, repositoriesPanel, severityTally } from "./view-repositories"
import { firstScan } from "./view-states"
import { Number as Num, Array as Arr, String as Str, Option } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { TextLink, TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

// Every repository at once: each vulnerable package a row and the riskiest repositories a column,
// a dot where the package is open; the rest are counted. A row opens to every repository it is in.

type H = Html.H<Message>
type Clock = Readonly<{ nowMs: number; timeZone: string }>

const shortName = (fullName: string): string =>
	Str.slice(
		Option.match(Str.indexOf("/")(fullName), {
			onNone: () => 0,
			onSome: (slash) => Num.increment(slash),
		}),
	)(fullName)

/** Production can only fade a dot when some service reports the commit it runs. */
const isReachKnown = (production: DependencyProductionCoverage): boolean =>
	production.available && production.linkedServices > 0

const advisoryCount = (step: UpgradeStep): string =>
	countLabel(Num.sum(step.fixes.length, step.unfixed.length), "advisory", "advisories")

const reachOf = (step: UpgradeStep): string =>
	step.services.length === 0 ? "not seen running" : `runs in ${Arr.join(step.services, ", ")}`

const cellLabel = (row: PackageRow, repository: DependencyScanRepository, step: UpgradeStep): string =>
	Arr.join(
		[
			`${row.packageName} in ${repository.fullName}`,
			SEVERITY_LABEL[step.severity],
			advisoryCount(step),
			reachOf(step),
		],
		", ",
	)

const dotOf = (h: H, step: UpgradeStep, reachKnown: boolean) =>
	advisoryDot(h, step.severity, cn(reachKnown && step.productionSpans === 0 && "opacity-40"))

const cell = (h: H, row: PackageRow, repository: DependencyScanRepository, reachKnown: boolean) => {
	const step = row.steps.get(repository.id)
	return TableCell(h, "text-center").children(
		step === undefined
			? null
			: TextLink(h, {
					href: dependenciesHref(repository.id),
					tone: "muted",
					className: "size-6 justify-center",
					isFilledOnHover: true,
				})
					.attrs({
						"aria-label": cellLabel(row, repository, step),
						title: cellLabel(row, repository, step),
					})
					.children(dotOf(h, step, reachKnown)),
	)
}

const packageCell = (h: H, row: PackageRow, isExpanded: boolean) =>
	TableCell(h, "sticky left-0 z-10 bg-card").children(
		Pressable(h, { className: "flex min-w-0 max-w-64 items-center gap-2 text-left" })
			.attr("aria-expanded", isExpanded ? "true" : "false")
			.on("click", Message.ClickedPackage({ key: row.key }))
			.children(
				Icon(h, isExpanded ? "ChevronDownIcon" : "ChevronRightIcon", {
					size: 12,
					className: "shrink-0 text-muted-foreground",
				}),
				VStack(h, { gap: "0", shrink: true }).children(
					Typography(h, { size: "sm", mono: true, truncate: true }).children(row.packageName),
					Typography(h, { size: "xs", tone: "muted" }).children(row.ecosystem),
				),
			),
	)

/** The repositories the package is open in, worst first, with the bump each one needs. */
const expansion = (
	h: H,
	row: PackageRow,
	repositories: ReadonlyMap<string, DependencyScanRepository>,
	options: Readonly<{ reachKnown: boolean; span: number; isFull: boolean }>,
) => {
	const steps = [...row.steps.values()]
	const shown = options.isFull ? steps : steps.slice(0, EXPANSION_ROWS)
	return TableRow(h)
		.key(`${row.key}/repositories`)
		.children(
			TableCell(h, "bg-surface-sunken whitespace-normal")
				.attr("colspan", String(options.span))
				.children(
					VStack(h, { gap: "1.5", as: "ul", className: "w-0 min-w-full py-1 pl-5" }).children(
						...Arr.map(shown, (step) =>
							HStack(h, {
								align: "center",
								wrap: true,
								shrink: true,
								as: "li",
								className: "gap-x-3 gap-y-0.5 text-xs",
							})
								.key(step.key)
								.children(
									dotOf(h, step, options.reachKnown),
									TextLink(h, {
										href: dependenciesHref(step.repositoryId),
										className: "w-48 truncate",
									}).children(
										repositories.get(step.repositoryId)?.fullName ?? step.repositoryId,
									),
									Typography(h, { mono: true, tone: "muted" }).children(
										step.target === null
											? `${Arr.join(step.installed, ", ")}, no fix yet`
											: `${Arr.join(step.installed, ", ")} → ${step.target}`,
									),
									Typography(h, { tone: "muted" }).children(
										`${advisoryCount(step)} · ${reachOf(step)}`,
									),
								),
						),
					),
					shown.length === steps.length
						? null
						: TextLinkButton(h, { tone: "muted", size: "xs", className: "ml-5" })
								.on("click", Message.ClickedShowAllRepositories({ key: row.key }))
								.children(
									`Show all ${countLabel(steps.length, "repository", "repositories")}`,
								),
				),
		)
}

/** How many repositories have the package, and how many of them run it: the numbers that hold at any size. */
const countCell = (h: H, count: number) =>
	TableCell(h, "text-right").children(
		Typography(h, { size: "sm", numeric: true, tone: count === 0 ? "muted" : "foreground" }).children(
			String(count),
		),
	)

const runningCount = (row: PackageRow): number =>
	Arr.filter([...row.steps.values()], (step) => step.productionSpans > 0).length

const columnHead = (h: H, repository: DependencyScanRepository) =>
	TableHead(
		h,
		[
			TextLink(h, {
				href: dependenciesHref(repository.id),
				tone: "muted",
				className: "max-w-20 align-bottom",
			})
				.attrs({ "aria-label": repository.fullName, title: repository.fullName })
				.children(Typography(h, { truncate: true }).children(shortName(repository.fullName))),
		],
		"w-20 text-center",
	)

const matrixTable = (h: H, model: Model, digest: Digest, reachKnown: boolean) => {
	const columns = digest.affected.slice(0, MATRIX_COLUMNS)
	const byId = new Map(Arr.map(digest.repositories, (repository) => [repository.id, repository] as const))
	const span = Num.sum(columns.length, reachKnown ? 4 : 3)
	return Table(h, { variant: "bare", ariaLabel: "Vulnerable packages by repository" }).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, ["Package"], undefined, undefined, true),
				TableHead(h, ["Fix to"], "w-24 text-right"),
				TableHead(h, ["Repos"], "w-16 text-right").attr(
					"title",
					"Repositories the package is open in",
				),
				reachKnown
					? TableHead(h, ["In prod"], "w-16 text-right").attr(
							"title",
							"Of them, the ones running in production",
						)
					: null,
				...Arr.map(columns, (repository) => columnHead(h, repository)),
			),
		),
		TableBody(h).children(
			...Arr.flatMap(digest.packages, (row) => {
				const isExpanded = model.expandedPackages.includes(row.key)
				return [
					TableRow(h)
						.key(row.key)
						.children(
							packageCell(h, row, isExpanded),
							TableCell(h, "text-right").children(
								row.target === null
									? Typography(h, { size: "xs", tone: "muted" }).children("No fix yet")
									: Typography(h, { size: "xs", mono: true }).children(row.target),
							),
							countCell(h, row.steps.size),
							reachKnown ? countCell(h, runningCount(row)) : null,
							...Arr.map(columns, (repository) => cell(h, row, repository, reachKnown)),
						),
					...(isExpanded
						? [
								expansion(h, row, byId, {
									reachKnown,
									span,
									isFull: model.fullPackages.includes(row.key),
								}),
							]
						: []),
				]
			}),
		),
	)
}

const legend = (h: H, reachKnown: boolean, rest: number): ReadonlyArray<View.Content<Message>> => {
	const parts = [
		...(reachKnown ? ["Solid: runs in production. Faded: not seen running."] : []),
		...(rest > 0
			? [`The ${MATRIX_COLUMNS} riskiest repositories have a column; open a package for the others.`]
			: []),
	]
	return parts.length === 0
		? []
		: [
				Typography(h, { size: "xs", tone: "muted", as: "p", className: stripClass("foot") }).children(
					Arr.join(parts, " "),
				),
			]
}

const matrixPanel = (h: H, model: Model, digest: Digest, production: DependencyProductionCoverage) => {
	if (digest.packages.length === 0)
		return Arr.every(digest.repositories, readEverything)
			? cleanState(h, digest.repositories)
			: Panel(h).children(EmptyMessage(h).children("No open advisories in the latest scans"))
	const reachKnown = isReachKnown(production)
	return Panel(h, { className: "overflow-hidden" }).children(
		...productionHint(h, production),
		h.div.class("overflow-x-auto").children(matrixTable(h, model, digest, reachKnown)),
		...legend(h, reachKnown, Num.subtract(digest.affected.length, MATRIX_COLUMNS)),
	)
}

/** A repository whose latest scan missed something, so the matrix is not read as its whole story. */
const hasScanProblem = (repository: DependencyScanRepository): boolean => {
	const scan = repository.latestScan
	return (
		scan !== null &&
		(scan.error !== null ||
			scan.status === "failed" ||
			Arr.some(scan.lockfiles, (lockfile) => lockfile.status !== "parsed"))
	)
}

/** One line however many there are; the Repositories tab names them. */
const scanProblems = (
	h: H,
	repositories: ReadonlyArray<DependencyScanRepository>,
): ReadonlyArray<View.Content<Message>> => {
	const count = Arr.filter(repositories, hasScanProblem).length
	return count === 0
		? []
		: [
				HStack(h, { gap: "2", wrap: true }).children(
					Icon(h, "CircleWarningIcon", { size: 14, className: "shrink-0 text-severity-warn" }),
					Typography(h, { size: "xs", tone: "muted" }).children(
						`${countLabel(count, "repository", "repositories")} could not be read in full.`,
					),
					TextLink(h, { size: "xs", href: dependenciesHref(null, "repositories") }).children(
						"See which",
					),
				),
			]
}

/** Every repository: the switcher, the open findings by severity, then the matrix, repositories or advisories. */
export const allRepositoriesPane = (
	h: H,
	model: Model,
	state: Readonly<{
		repositories: ReadonlyArray<DependencyScanRepository>
		findings: ReadonlyArray<DependencyFindingView>
		production: DependencyProductionCoverage
	}>,
	clock: Clock,
): ReadonlyArray<View.Content<Message>> => {
	const { repositories, findings, production } = state
	const digest = digestOf(repositories, findings)
	const switcher = scopeSwitcher(h, model, digest, [
		Typography(h, { size: "xs", tone: "muted" }).children(
			`${countLabel(digest.open, "open advisory", "open advisories")} in ${digest.affected.length} of ${countLabel(repositories.length, "repository", "repositories")}. ${scannedCount(repositories)} / ${repositories.length} scanned.`,
		),
	])
	const hasScans = scannedCount(repositories) > 0
	return [
		switcher,
		// Before any scan there is nothing to count: say the first one is coming.
		...(hasScans
			? [severityTally(h, findings), ...scanProblems(h, repositories)]
			: [firstScan(h, model, repositories)]),
		paneTabs(h, null, model.pane, {
			summary: { label: "Packages", count: digest.packages.length },
			repositories: repositories.length,
			advisories: digest.open,
		}),
		model.pane === "summary"
			? // Nothing to chart yet, so the packages view is each repository with its Scan now.
				hasScans
				? matrixPanel(h, model, digest, production)
				: repositoriesPanel(h, model, digest, clock)
			: model.pane === "repositories"
				? repositoriesPanel(h, model, digest, clock)
				: findingsSection(h, model, state, clock),
	]
}
