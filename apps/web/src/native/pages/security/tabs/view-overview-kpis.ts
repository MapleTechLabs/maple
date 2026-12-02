// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Overview tab's totals and targets table (Effect UI), as `page/security/tabs/view-overview`. */
import type { SecurityAuditFinding, SecurityAuditRun, SecurityAuditTarget } from "@maple/domain/http"
import type { Html } from "@effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "@maple/views/kit/Icon"
import { Meter } from "@maple/views/kit/Meter"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { ROW_LINK_LIFT, RowLink, TableCell, TableRow } from "@maple/views/kit/Table"
import { TextLink, TextLinkButton } from "@maple/views/kit/TextLink"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass } from "@maple/views/ui/stack"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr, Option, String as Str } from "effect"
import { bucketOf, countByBucket, isUnverified } from "../../../../page/security/kit/findings"
import {
	formatElapsed,
	formatUsd,
	type Gate,
	gateOf,
	isLive,
	modelLabel,
	refLabel,
	runToneOf,
	runTotalUsd,
	SECURITY_SEVERITY_LABEL,
	targetParts,
} from "../../../../page/security/kit/format"
import { leadsLine, stopSummaryOf } from "../../../../page/security/kit/outcome"
import { AppRoute, hrefOf } from "../../../../route"
import { GatedControl } from "../../../kit/GatedControl"
import { SeverityDot } from "../../../kit/IssueTriage"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import { RepositoryName, RunStatusBadge } from "../kit/CodeParts"
import { Placeholder } from "../Parts"
import { NARROW_TWO_COLUMNS, ROOMY_COLUMN, WIDE_COLUMN } from "../sources"
import {
	coverageAcross,
	coverageOf,
	coverageSettled,
	failureOf,
	findingsStateOf,
	latestDetailOf,
	latestRunFor,
	openConfirmed,
	openNeedsValidation,
	RUN_LIST_CAP,
	type ResolvedCounts,
	resolvedCounts,
	settingsOf,
	type Spend,
	spendThisMonth,
} from "./derive"
import { TabsMessage as Msg, type TabsView } from "./messages"

type H = Html.H<Msg>

export const runHref = (run: SecurityAuditRun) => hrefOf(AppRoute.SecurityRun({ runId: run.id }))
const targetRunsHref = (target: SecurityAuditTarget) =>
	hrefOf(AppRoute.SecurityCodeRuns({ search: { target: target.id } }))

/** One target's findings, its gate, or null while unknown. */
const findingsOfTarget = (
	view: TabsView,
	targetId: string,
): ReadonlyArray<SecurityAuditFinding> | Gate | null => {
	const failure = failureOf(view.data.findings)
	if (failure !== null) return gateOf(failure)
	const slot = view.data.findings
	return slot._tag === "Success" ? (slot.value[targetId]?.findings ?? null) : null
}

/** What the spend covers, and plainly when it is not all of it. */
const spendNote = (spend: Spend): string =>
	Arr.join(
		[
			`${formatNumber(spend.tokens)} tokens`,
			...(spend.unpriced === 0
				? []
				: [`models not yet priced for ${spend.unpriced} ${spend.unpriced === 1 ? "run" : "runs"}`]),
			...(spend.isPartial ? [`newest ${RUN_LIST_CAP} runs per target only`] : []),
		],
		" · ",
	)

/** A UTC month boundary as `Nov 1`, with the timezone card on hover. */
const MonthDay = (h: H, epochMs: number) =>
	Timestamp(h, {
		value: epochMs,
		timeZone: "UTC",
		label: new Date(epochMs).toLocaleDateString("en-US", {
			month: "short",
			day: "numeric",
			timeZone: "UTC",
		}),
	})

/** This month's spend against the org's limit; the runs' own costs until the settings load. */
const SpendTile = (h: H, view: TabsView) => {
	const settings = settingsOf(view.data)
	if (settings === null && failureOf(view.data.settings) !== null)
		return StatRailItem(h, {
			eyebrow: "Spend this month",
			value: "Unavailable",
			valueClassName: "text-base",
			compact: true,
			action: TextLinkButton(h, { size: "2xs", tone: "muted" })
				.on("click", Msg.ClickedRetry())
				.children("Try again"),
			subline: "Couldn't load the spend limit",
		})
	if (settings === null) {
		const spend = spendThisMonth(view.data)
		return StatRailItem(h, {
			eyebrow: "Spend this month",
			value: formatUsd(spend.costUsd),
			compact: true,
			subline: spendNote(spend),
		})
	}
	const limit = settings.monthlySpendLimitUsd
	const isReached = settings.spentUsd >= limit
	return StatRailItem(h, {
		eyebrow: "Spend this month",
		value: formatUsd(settings.spentUsd),
		hint: `of ${formatUsd(limit)}`,
		tone: isReached ? "warn" : undefined,
		compact: true,
		action: GatedControl(h, view, "security_audit:run", (isDisabled) => {
			const link = TextLinkButton(h, { size: "2xs", tone: "muted", isDisabled }).children("Edit limit")
			return isDisabled ? link : link.on("click", Msg.ClickedSpendAndModels())
		}),
		subline: VStack(h, { gap: "1.5", as: "span" }).children(
			Meter(h, {
				value: Math.min(settings.spentUsd, limit),
				max: limit,
				tone: isReached ? "warn" : undefined,
				label: `${formatUsd(settings.spentUsd)} of ${formatUsd(limit)} spent this month`,
			}),
			h.span.children(
				isReached
					? "Limit reached · runs resume "
					: `${formatUsd(limit - settings.spentUsd)} left · resets `,
				MonthDay(h, settings.resetsAt),
			),
		),
	})
}

/** "2 fixed · 1 dismissed": how the closed findings closed, zeros left out. */
const resolvedLine = (resolved: ResolvedCounts): string =>
	Arr.join(
		Arr.map(
			Arr.filter(
				[
					[resolved.fixed, "fixed"],
					[resolved.dismissed, "dismissed"],
					[resolved.acceptedRisk, "accepted risk"],
				] as const,
				([count]) => count > 0,
			),
			([count, label]) => `${count} ${label}`,
		),
		" · ",
	)

/** The Findings tab at the first status that has something in it. */
const resolvedHref = (resolved: ResolvedCounts): string =>
	hrefOf(
		AppRoute.SecurityCodeFindings({
			search: {
				status: resolved.fixed > 0 ? "fixed" : resolved.dismissed > 0 ? "dismissed" : "accepted_risk",
			},
		}),
	)

export const Kpis = (h: H, view: TabsView) => {
	const state = findingsStateOf(view.data)
	const findings = state._tag === "Ready" ? state.findings : []
	const confirmed = openConfirmed(findings).length
	const toValidate = openNeedsValidation(findings).length
	// Gated reads as words; still loading is the same still block as every other placeholder.
	const unknown =
		state._tag === "Ready"
			? null
			: state._tag === "Gated"
				? "Needs a role that opens Security"
				: Placeholder(h, "h-7 w-10")
	const coverage = coverageAcross(view.data)
	// Until its reads land, an empty sum is unknown, not "not mapped".
	const coverageUnknown = coverage === null && !coverageSettled(view.data)
	const resolved = resolvedCounts(findings)
	return StatRail(h, { columns: 4, className: NARROW_TWO_COLUMNS }).children(
		StatRailItem(h, {
			eyebrow: "Open leads",
			value: unknown ?? String(confirmed + toValidate),
			compact: true,
			subline: unknown === null ? leadsLine(confirmed, toValidate) : undefined,
		}),
		StatRailItem(h, {
			eyebrow: "Resolved",
			value: unknown ?? String(resolved.total),
			compact: true,
			action:
				unknown === null && resolved.total > 0
					? Typography(h, { size: "2xs" }).children(
							TextLink(h, { tone: "muted", href: resolvedHref(resolved) }).children("View"),
						)
					: undefined,
			subline:
				unknown !== null
					? undefined
					: resolved.total === 0
						? "fixed by a later run, or triaged"
						: resolvedLine(resolved),
		}),
		StatRailItem(h, {
			eyebrow: "Coverage",
			value: coverageUnknown
				? Placeholder(h, "h-7 w-10")
				: coverage === null
					? "Not mapped"
					: `${coverage.closed} / ${coverage.total}`,
			hint: coverage === null ? undefined : "units",
			valueClassName: coverage === null && !coverageUnknown ? "text-base" : undefined,
			compact: true,
			subline:
				coverage === null
					? coverageUnknown
						? undefined
						: "no run has mapped a repository yet"
					: VStack(h, { gap: "1.5", as: "span" }).children(
							Meter(h, {
								value: coverage.closed,
								max: coverage.total,
								label: `${coverage.closed} of ${coverage.total} units closed`,
							}),
							`latest run of ${coverage.targets} ${coverage.targets === 1 ? "target" : "targets"}`,
						),
		}),
		SpendTile(h, view),
	)
}

/** "3 high, 1 unverified": how many of a severity's count are estimates. */
const countTitle = (
	count: number,
	severity: "critical" | "high" | "medium" | "low",
	unverified: ReadonlyArray<SecurityAuditFinding>,
): string => {
	const estimated = Arr.filter(unverified, (finding) => bucketOf(finding) === severity).length
	const base = `${count} ${Str.toLowerCase(SECURITY_SEVERITY_LABEL[severity])}`
	return estimated === 0 ? base : `${base}, ${estimated} unverified`
}

const SEVERITIES = ["critical", "high", "medium", "low"] as const

/** Open leads by severity as dots (estimates included), then the unscored ones still to validate. */
const LeadCounts = (h: H, findings: ReadonlyArray<SecurityAuditFinding>) => {
	const open = [...openConfirmed(findings), ...openNeedsValidation(findings)]
	const counts = countByBucket(open)
	const unverified = Arr.filter(open, isUnverified)
	const toValidate = counts.needs_validation
	return HStack(h, {
		gap: "2.5",
		align: "center",
		as: "span",
		className: typographyClass({ size: "xs", numeric: true }),
	}).children(
		...Arr.map(SEVERITIES, (severity) =>
			h.span
				.key(severity)
				// Lifted over the row link so its title still shows on hover.
				.attrs({
					class: cn(hstackClass({ gap: "1.5", inline: true }), ROW_LINK_LIFT),
					title: countTitle(counts[severity], severity, unverified),
				})
				.children(SeverityDot(h, severity), String(counts[severity])),
		),
		...(toValidate === 0
			? []
			: [
					h.span
						.key("to-validate")
						.class("whitespace-nowrap font-sans text-muted-foreground")
						.children(`+${toValidate} to validate`),
				]),
	)
}

/** Names the open-findings dots once, in the panel header, so each row stays four numbers. */
export const SeverityLegend = (h: H) =>
	HStack(h, { gap: "2.5", as: "span" })
		.attr("aria-hidden", "true")
		.children(
			...Arr.map(SEVERITIES, (severity) =>
				HStack(h, { gap: "1.5", inline: true, as: "span" })
					.key(severity)
					.children(SeverityDot(h, severity), SECURITY_SEVERITY_LABEL[severity]),
			),
		)

const LastRunCell = (h: H, view: TabsView, run: SecurityAuditRun | undefined) => {
	if (run === undefined) return Typography(h, { size: "xs", tone: "muted" }).children("No run yet")
	const detail = isLive(run)
		? `running for ${formatElapsed(view.model.nowMs - run.startedAt)}`
		: run.status === "failed"
			? (run.error ?? "the audit could not start")
			: run.status === "incomplete"
				? stopSummaryOf(run.incompleteReason)
				: `${formatElapsed((run.finishedAt ?? run.startedAt) - run.startedAt)} · ${refLabel(run.sourceRef)}`
	return VStack(h, { gap: "1", align: "start", shrink: true }).children(
		RunStatusBadge(h, run),
		h.span
			.attrs({
				class: cn("max-w-56 truncate text-xs text-muted-foreground", ROW_LINK_LIFT),
				title: detail,
			})
			.children(detail),
	)
}

const CoverageCell = (h: H, view: TabsView, run: SecurityAuditRun | undefined) => {
	const detail = run === undefined ? null : latestDetailOf(view.data, run.id)
	if (run === undefined || detail === null || detail.unitTotal === 0)
		return Typography(h, { size: "xs", tone: "muted", className: "whitespace-nowrap" }).children(
			run === undefined ? "" : "not mapped",
		)
	const { closed, total } = coverageOf(detail)
	return HStack(h, { gap: "2", justify: "end" }).children(
		Meter(h, {
			value: closed,
			max: total,
			tone: runToneOf(run),
			className: "w-10",
			label: `${closed} of ${total} units closed`,
		}),
		Typography(h, { size: "xs", tone: "muted", numeric: true, className: "whitespace-nowrap" }).children(
			`${closed} / ${total}`,
		),
	)
}

/** One span per part, so the ellipsis lands inside a word rather than after a separator's space. */
const MetaLine = (h: H, parts: ReadonlyArray<string>, title: string) =>
	h.span
		.attrs({
			class: cn("flex max-w-72 min-w-0 overflow-hidden text-xs text-muted-foreground", ROW_LINK_LIFT),
			title,
		})
		.children(
			...Arr.map(parts, (part, index) =>
				h.span
					.key(String(index))
					.class(cn("whitespace-pre", index === parts.length - 1 ? "min-w-0 truncate" : "shrink-0"))
					.children(index === 0 ? part : ` · ${part}`),
			),
		)

/** The model a target hunts with: its own pick, else the org's. */
const targetModelOf = (view: TabsView, target: SecurityAuditTarget): string | null => {
	const id = target.discoveryModel ?? settingsOf(view.data)?.discoveryModel ?? null
	return id === null ? null : modelLabel(id)
}

export const TargetRow = (h: H, view: TabsView, target: SecurityAuditTarget) => {
	const run = latestRunFor(view.data, target.id)
	const findings = findingsOfTarget(view, target.id)
	const href = run === undefined ? targetRunsHref(target) : runHref(run)
	// Model first so a long scope path is what truncates.
	const parts = Arr.filter([targetModelOf(view, target), ...targetParts(target)], (part) => part !== null)
	const leads =
		typeof findings === "object" && findings !== null
			? run !== undefined && run.status !== "failed"
				? LeadCounts(h, findings)
				: findings.length === 0
					? Typography(h, { size: "xs", tone: "muted" }).children("No completed run")
					: LeadCounts(h, findings)
			: Typography(h, { size: "xs", tone: "muted" }).children(
					findings === "forbidden" ? "Needs a role that opens Security" : "",
				)
	return TableRow(h)
		.key(target.id)
		.children(
			TableCell(h).children(
				// The name is the row's link, stretched over the whole row.
				RowLink(h, { href, className: hstackClass({ gap: "2.5", shrink: true }) }).children(
					Icon(h, "GithubIcon", { size: 16, className: "shrink-0 text-muted-foreground" }),
					VStack(h, { shrink: true, as: "span" }).children(
						RepositoryName(
							h,
							target.repository,
							typographyClass({ size: "sm", weight: "medium" }),
						),
						MetaLine(h, parts, Arr.join(parts, " · ")),
						// Phones drop the run and leads columns, so their gist rides here.
						h.span
							.class("mt-1.5 flex flex-wrap items-center gap-2 sm:hidden")
							.children(...(run === undefined ? [] : [RunStatusBadge(h, run)]), leads),
					),
				),
			),
			TableCell(h, WIDE_COLUMN).children(LastRunCell(h, view, run)),
			TableCell(h, WIDE_COLUMN).children(leads),
			TableCell(h, cn("text-right", WIDE_COLUMN)).children(CoverageCell(h, view, run)),
			TableCell(
				h,
				cn(typographyClass({ numeric: true, className: "text-right" }), WIDE_COLUMN),
			).children(run === undefined ? "" : formatUsd(runTotalUsd(run))),
			TableCell(h, cn("w-8", ROOMY_COLUMN)).children(
				Icon(h, "ChevronRightIcon", { size: 14, className: "text-muted-foreground" }),
			),
		)
}

export const repositoryNameOf = (
	targets: ReadonlyArray<SecurityAuditTarget>,
	targetId: string,
	fallback: string,
) =>
	Option.match(
		Arr.findFirst(targets, (target) => target.id === targetId),
		{ onNone: () => fallback, onSome: (target) => target.repository },
	)
