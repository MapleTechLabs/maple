/** What a live run is doing right now (Effect UI): its phase, the agents at work, and its spend against the limit. */
import { Timestamp } from "@maple/views/kit/Timestamp"
import type { SecurityAuditRunDetail, SecurityAuditSettings, SecurityAuditUnit } from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Icon } from "@maple/views/kit/Icon"
import { SegmentedBar } from "@maple/views/kit/Meter"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Swatch } from "@maple/views/kit/Swatch"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, Number as Num, Option } from "effect"
import { formatElapsed, formatUsd } from "../kit/format"
import { roleName, unitName } from "../kit/outcome"
import { baseAgentId, checkedItemOf, lastActivityOf, nowOf, silentForOf } from "../kit/progress"
import { phasesOf, spendSplitOf } from "./derive"
import type { RunMessage } from "./messages"
import { PhaseStrip } from "./view-header"

type H = Html.H<RunMessage>
type ActiveAgent = NonNullable<SecurityAuditRunDetail["activity"]>["activeAgents"][number]

/** Agents listed before the rest fold into a count. */
const SHOWN_AGENTS = 6

/** What an agent works on: a hunter's units by name, a verifier's claim. */
const subjectOf = (agent: ActiveAgent, units: ReadonlyArray<SecurityAuditUnit>): string => {
	const [first, ...rest] = Arr.filter(units, (unit) => unit.agentId === baseAgentId(agent.agentId))
	return first === undefined
		? Option.getOrElse(checkedItemOf(agent.agentId), () => "")
		: rest.length === 0
			? unitName(first)
			: `${unitName(first)} and ${rest.length} more`
}

const AgentRow = (h: H, agent: ActiveAgent, units: ReadonlyArray<SecurityAuditUnit>, nowMs: number) => {
	const subject = subjectOf(agent, units)
	return HStack(h, { as: "li", gap: "3", align: "baseline", className: "text-sm" })
		.key(agent.agentId)
		.attr("title", agent.agentId)
		.children(
			h.span.class("w-28 shrink-0").children(roleName(agent.role)),
			Typography(h, { size: "xs", tone: "muted", truncate: true, className: "flex-1" }).children(
				subject,
			),
			Typography(h, { size: "xs", tone: "muted", numeric: true, className: "shrink-0" }).children(
				formatElapsed(Num.subtract(nowMs, agent.startedAt)),
			),
		)
}

const Heading = (h: H, title: string, aside: string) =>
	HStack(h, { gap: "3", align: "baseline", justify: "between" }).children(
		Typography(h, { size: "xs", weight: "medium", tone: "muted" }).children(title),
		Typography(h, { size: "xs", tone: "muted", numeric: true }).children(aside),
	)

const Agents = (
	h: H,
	run: SecurityAuditRunDetail,
	units: ReadonlyArray<SecurityAuditUnit>,
	nowMs: number,
	isSilent: boolean,
) => {
	const agents = run.activity?.activeAgents ?? []
	const hidden = Num.subtract(agents.length, SHOWN_AGENTS)
	return VStack(h, { gap: "3", className: "min-w-0 bg-card p-4" }).children(
		Heading(h, "Agents at work", `${agents.length} now, ${run.invocationsSpent} started`),
		agents.length === 0
			? Typography(h, { size: "sm", tone: "muted" }).children(
					isSilent
						? "None right now."
						: "None right now. The run is between steps and starts the next one on its own.",
				)
			: VStack(h, { as: "ul", gap: "2" })
					.attr("aria-label", "Agents at work")
					.children(
						...Arr.map(agents.slice(0, SHOWN_AGENTS), (agent) =>
							AgentRow(h, agent, units, nowMs),
						),
						...(hidden <= 0
							? []
							: [
									h.li
										.key("rest")
										.class(typographyClass({ size: "xs", tone: "muted" }))
										.children(`and ${hidden} more`),
								]),
					),
	)
}

const Part = (h: H, className: string, label: string, usd: number) =>
	HStack(h, { gap: "2", align: "center", as: "span", className: "text-xs" }).children(
		Swatch(h, { className }),
		Typography(h, { tone: "muted" }).children(label),
		h.span.class("ml-auto tabular-nums").children(formatUsd(usd)),
	)

const RUN_FILL = "bg-primary"
const OTHERS_FILL = "bg-foreground-subtle"
const KEPT_FILL = "bg-severity-debug"
const LEFT_FILL = "bg-surface-strong"

/** This month's limit as one bar: this run, the other audits, what is kept for checks, what is left. */
const Spend = (h: H, run: SecurityAuditRunDetail, settings: SecurityAuditSettings) => {
	const split = spendSplitOf(run, settings)
	return VStack(h, { gap: "3", className: "min-w-0 bg-card p-4" }).children(
		Heading(h, "Monthly spend limit", formatUsd(split.limitUsd)),
		SegmentedBar(h, {
			total: Num.ReducerMax.combine(split.limitUsd, settings.spentUsd),
			minVisible: 0.5,
			label: `${formatUsd(settings.spentUsd)} of ${formatUsd(split.limitUsd)} spent this month${split.runUsd === null ? "" : `, ${formatUsd(split.runUsd)} by this run`}`,
			segments: [
				{ key: "run", value: split.runUsd ?? 0, className: RUN_FILL },
				{ key: "others", value: split.othersUsd, className: OTHERS_FILL },
				{ key: "kept", value: split.keptUsd, className: KEPT_FILL },
			],
		}),
		h.div
			.class("grid grid-cols-2 gap-x-6 gap-y-1.5")
			.children(
				...(split.runUsd === null
					? [Part(h, OTHERS_FILL, "Spent this month", split.othersUsd)]
					: [
							Part(h, RUN_FILL, "This run", split.runUsd),
							Part(h, OTHERS_FILL, "Other audits", split.othersUsd),
						]),
				Part(h, KEPT_FILL, "Kept for checks", split.keptUsd),
				Part(h, LEFT_FILL, "Left", split.leftUsd),
			),
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
			"The run stops looking for more before it touches what is kept, so what it found still gets checked.",
		),
	)
}

/** A live run that has gone quiet: nothing is lost by cancelling it. */
const SilentNote = (h: H, silentMs: number) =>
	Alert(h, { variant: "warn" }).children(
		Icon(h, "AlertWarningIcon"),
		AlertTitle(h).children(`No activity for ${formatElapsed(silentMs)}`),
		AlertDescription(h).children(
			"That is longer than any agent takes. If nothing changes, cancel the run and start a new one. What it found so far stays in the list of findings.",
		),
	)

/** The live run's own panel, first on its page. `settings` is null while unread or refused. */
export const LiveProgress = (
	h: H,
	run: SecurityAuditRunDetail,
	units: ReadonlyArray<SecurityAuditUnit>,
	settings: SecurityAuditSettings | null,
	nowMs: number,
	timeZone: string,
) => {
	const now = nowOf(run)
	const silent = silentForOf(run, nowMs)
	const lastActivity = lastActivityOf(run)
	return [
		...(silent === null ? [] : [SilentNote(h, silent)]),
		Panel(h, { className: "min-w-0 overflow-hidden" })
			.attr("aria-label", "Progress")
			.children(
				PanelHeader(h, {
					title: now.title,
					description: now.detail,
					action: Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
						Timestamp(h, {
							value: lastActivity,
							nowMs,
							timeZone,
							label: `${formatElapsed(Num.subtract(nowMs, lastActivity))} ago`,
							prefix: "last activity",
						}),
					),
				}),
				PhaseStrip(h, phasesOf(run), true),
				h.div
					.class(settings === null ? "grid" : "grid gap-px bg-border lg:grid-cols-2")
					.children(
						Agents(h, run, units, nowMs, silent !== null),
						...(settings === null ? [] : [Spend(h, run, settings)]),
					),
			),
	]
}
