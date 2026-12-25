/** The column beside the page's main content: what happened, what it adds to the bill, what to know. */
import type { V2Migration, V2MigrationActivity, V2MigrationHistory } from "@maple/domain/http/v2"
import { MIGRATION_AGENT_QUIET_MS, type MigrationActivityTone } from "@maple/domain/migration/model"
import { countLabel } from "@maple/ui/lib/format"
import type { Tone } from "@maple/ui/lib/tone"
import { Icon } from "@maple/views/kit/Icon"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, DateTime, Number as Num, Option, String as Str } from "effect"
import type { PageState } from "./def"
import {
	billedHistory,
	byTool,
	cannotMoveTotal,
	historyName,
	importedFigures,
	isImportOver,
	selectedHistory,
	signalNames,
	usageOf,
} from "./derive"
import {
	activeToolNames,
	amountLabel,
	type Clock,
	kindCount,
	listOf,
	momentLabel,
	type PeriodAmount,
	totalUsageLabel,
	usageLabel,
} from "./format"
import { MigrationMessage } from "./messages"
import { promptSentence } from "./prompt"
import { cannotMoveKinds } from "./view-check"
import {
	CopyPromptButton,
	ExplainedRow,
	FigureRow,
	type H,
	openItems,
	PanelNote,
	RowList,
} from "./view-parts"

const DOT = {
	ok: "info",
	info: "done",
	warn: "warn",
	problem: "live",
} as const satisfies { readonly [Kind in MigrationActivityTone]: Tone }

/** Whose name stands under an entry; the agent's is in the panel's header. */
const actorOf = (entry: V2MigrationActivity): string | null => {
	switch (entry.actor) {
		case "agent":
			return null
		case "maple":
			return "Maple"
		case "person":
			// The API does not say who, so it is not "you" to someone else looking.
			return "Someone in your team"
	}
}

const ActivityRow = (h: H, state: PageState, entry: V2MigrationActivity) => {
	const about = Arr.filter([actorOf(entry), entry.detail], (part): part is string => part !== null)
	return HStack(h, { as: "li", gap: "2.5", align: "start" })
		.key(entry.id)
		.children(
			Typography(h, { size: "xs", tone: "muted", numeric: true, className: "w-11 shrink-0" }).children(
				momentLabel(entry.at, state.clock),
			),
			StatusDot(h, { tone: DOT[entry.tone], className: "mt-1.5 shrink-0" }),
			VStack(h, { gap: "0.5", shrink: true }).children(
				Typography(h, { size: "xs", className: "break-words" }).children(entry.text),
				about.length > 0 &&
					Typography(h, { size: "xs", tone: "muted", className: "break-words" }).children(
						Arr.join(about, " · "),
					),
			),
		)
}

const agentState = (migration: V2Migration, clock: Clock): string | null => {
	const { turn, code } = migration.next_step
	if (code === "stopped") return "Stopped"
	const seen = migration.agent_last_seen_at
	// Only an agent that is expected to work is quiet. Else it waits for Maple or for a person.
	if (
		(turn === "agent" || turn === "problem") &&
		seen !== null &&
		Num.subtract(clock.nowMs, DateTime.toEpochMillis(DateTime.makeUnsafe(seen))) >
			MIGRATION_AGENT_QUIET_MS
	)
		return `Quiet since ${momentLabel(seen, clock)}`
	switch (turn) {
		case "agent":
			return "Active now"
		case "person":
			return "Waiting for you"
		case "done":
			return "Finished"
		default:
			return null
	}
}

const AgentLabel = (h: H, clock: Clock, migration: V2Migration) => {
	const state = agentState(migration, clock)
	return HStack(h, { gap: "1.5" }).children(
		Icon(h, "SquareTerminalIcon", { size: 14, className: "shrink-0 text-muted-foreground" }),
		Typography(h, { size: "xs" }).children(migration.agent_name ?? "Your agent"),
		state !== null && Typography(h, { size: "xs", tone: "muted" }).children(state),
	)
}

export const ActivityPanel = (h: H, state: PageState, migration: V2Migration) => {
	if (migration.activity.length === 0) return null
	return Panel(h).children(
		PanelHeader(h, {
			title: "Activity",
			action: migration.connected_at !== null && AgentLabel(h, state.clock, migration),
		}),
		VStack(h, { as: "ul", gap: "2.5", className: "max-h-112 overflow-y-auto px-4 py-3.5" })
			// A scroller the keyboard can reach.
			.attrs({ tabindex: "0", "aria-label": "Activity" })
			.children(Arr.map(migration.activity, (entry) => ActivityRow(h, state, entry))),
	)
}

export const OtherRepositoryPanel = (h: H, state: PageState) =>
	Panel(h, { divided: true }).children(
		PanelHeader(h, { title: "Code in another repository?", divided: false, className: "pb-2.5" }),
		PanelNote(h, "Run the prompt there too. Its services join this migration."),
		h.div.class("px-4 py-2.5").children(
			CopyPromptButton(h, state, {
				source: "repository",
				label: "Copy prompt",
				onCopy: MigrationMessage.ClickedCopy({
					source: "repository",
					sentence: promptSentence({ _tag: "Move" }),
				}),
				variant: "outline",
				size: "sm",
			}),
		),
	)

const RATES = "Maple's normal rates, same as live data"

/** More rows than this and a tool's signals share one. */
const MOST_ROWS = 6

type UsageRow = Readonly<{ label: string; usageUsd: number | null }>

const usageRows = (
	migration: V2Migration,
	rows: ReadonlyArray<V2MigrationHistory>,
	figuresOf: (row: V2MigrationHistory) => PeriodAmount,
): ReadonlyArray<UsageRow> => {
	if (rows.length <= MOST_ROWS)
		return Arr.map(rows, (row) => {
			const figures = figuresOf(row)
			const amount = amountLabel(row.signal, figures)
			const signal = Str.capitalize(historyName(migration, row))
			return {
				label: amount === null ? signal : `${signal}, ${amount}`,
				usageUsd: figures.usageUsd,
			}
		})
	return Arr.map(byTool(migration, rows), (entry) => ({
		label: `${entry.tool.name} ${signalNames(entry.rows)}`,
		// One unknown amount leaves the whole row unknown.
		usageUsd: Option.getOrNull(
			Option.map(
				Option.all(Arr.map(entry.rows, (row) => Option.fromNullOr(figuresOf(row).usageUsd))),
				Num.sumAll,
			),
		),
	}))
}

const UsageRows = (h: H, rows: ReadonlyArray<UsageRow>) =>
	Arr.map(rows, ({ label, usageUsd }) => FigureRow(h, { label, value: usageLabel(usageUsd) ?? "Unknown" }))

/** What the chosen history adds, before the import starts. */
export const PlannedUsagePanel = (h: H, migration: V2Migration) => {
	const { total, hasUnknown } = usageOf(migration)
	const rows = usageRows(
		migration,
		selectedHistory(migration),
		({ records, bytes, usage_usd: usageUsd }) => ({
			records,
			bytes,
			usageUsd,
		}),
	)
	return Panel(h, { divided: true }).children(
		PanelHeader(h, { title: "Usage this adds", description: RATES, divided: false, className: "pb-2.5" }),
		RowList(h, [
			...UsageRows(h, rows),
			FigureRow(h, {
				label: "In total",
				value: totalUsageLabel(total),
				isTotal: true,
			}),
		]),
		PanelNote(
			h,
			`${hasUnknown ? "Some sizes are not known yet, so the total can grow." : "What your plan includes is not taken off here."} You can change the history until the import starts.`,
		),
	)
}

/** What the imported history has added so far. */
export const UsagePanel = (h: H, migration: V2Migration) => {
	const history = billedHistory(migration)
	if (history.length === 0) return null
	const { soFar, isSoFarKnown, total, hasUnknown } = usageOf(migration)
	// A stopped one adds nothing more either.
	const isDone = isImportOver(migration) || migration.stopped_at !== null
	const rows = usageRows(
		migration,
		Arr.filter(history, (row) => row.imported_records > 0),
		importedFigures,
	)
	return Panel(h, { divided: true }).children(
		PanelHeader(h, {
			title: isDone ? "Usage" : "Usage so far",
			description: RATES,
			divided: false,
			className: "pb-2.5",
		}),
		RowList(h, [
			...UsageRows(h, rows),
			FigureRow(h, {
				label: isDone ? "In total" : "So far",
				value: !isSoFarKnown
					? "Unknown"
					: isDone || hasUnknown || total < 1
						? (usageLabel(soFar) ?? "")
						: `${usageLabel(soFar) ?? ""} of about ${usageLabel(total) ?? ""}`,
				isTotal: true,
			}),
		]),
	)
}

export const CannotMovePanel = (h: H, migration: V2Migration) => {
	const kinds = cannotMoveKinds(migration)
	if (kinds.length === 0) return null
	return Panel(h).children(
		PanelHeader(h, {
			title: `${countLabel(cannotMoveTotal(migration), "item")} can't move`,
			action: TextLinkButton(h, { tone: "muted", size: "xs" })
				.on("click", openItems({ state: "cannot_move" }))
				.children("See why"),
		}),
		RowList(
			h,
			Arr.map(kinds, ({ kind, count }) =>
				HStack(h, { as: "li", className: "px-4 py-2.5" }).children(
					Typography(h, { size: "ui", tone: "muted" }).children(kindCount(count, kind)),
				),
			),
		),
	)
}

export const StartFactsPanel = (h: H) =>
	Panel(h).children(
		PanelHeader(h, { title: "Good to know" }),
		RowList(h, [
			ExplainedRow(h, {
				icon: "PlugIcon",
				title: "Works with any tool",
				detail: "Sentry, Datadog, PostHog and SigNoz are ready. For any other tool, your agent writes the script from our spec.",
			}),
			ExplainedRow(h, {
				icon: "ShieldCheckIcon",
				title: "Nothing is switched off",
				detail: "Your tools keep receiving everything until you remove them.",
			}),
			ExplainedRow(h, {
				icon: "KeyIcon",
				title: "Keys stay with your agent",
				detail: "Maple gets the data, never the keys to your old tools.",
			}),
			ExplainedRow(h, {
				icon: "CircleDollarIcon",
				title: "Normal Maple pricing",
				detail: "Imported data is billed like live data. You see the amount before you merge.",
			}),
		]),
	)

export const RemovalFactsPanel = (h: H, migration: V2Migration) =>
	Panel(h).children(
		PanelHeader(h, { title: "Good to know" }),
		RowList(h, [
			ExplainedRow(h, {
				icon: "HistoryIcon",
				title: "You can go back",
				detail: "Revert the pull request and the old tools receive data again.",
			}),
			ExplainedRow(h, {
				icon: "CreditCardIcon",
				title: "Contracts end separately",
				detail: `Cancel ${listOf(activeToolNames(migration)) || "your old tools"} yourself after the merge.`,
			}),
		]),
	)

/** The whole way, before the first step. */
export const WhatHappensPanel = (h: H) => {
	const who = (label: string, isYou: boolean) =>
		Typography(h, { size: "ui", tone: isYou ? "foreground" : "muted" }).children(label)
	const you = who("You", true)
	const yours = "text-primary"
	return Panel(h).children(
		PanelHeader(h, { title: "What happens" }),
		RowList(h, [
			ExplainedRow(h, {
				icon: "UserIcon",
				iconClass: yours,
				title: "Paste the prompt",
				detail: "The agent connects to Maple and shows up here.",
				trailing: you,
			}),
			ExplainedRow(h, {
				icon: "UserIcon",
				iconClass: yours,
				title: "Give your agent access to your tools",
				detail: "It asks in its own chat, one tool at a time.",
				trailing: you,
			}),
			ExplainedRow(h, {
				icon: "UserIcon",
				iconClass: yours,
				title: "Read the plan, then merge the pull request",
				detail: "The plan lists everything that moves and the usage it adds.",
				trailing: you,
			}),
			ExplainedRow(h, {
				icon: "DownloadIcon",
				title: "History is imported",
				detail: "Newest days first. Old and new tools run side by side.",
				trailing: who("Maple", false),
			}),
			ExplainedRow(h, {
				icon: "UserIcon",
				iconClass: yours,
				title: "Next day, tell your agent to finish",
				detail: "It compares both tools, repairs differences and shows what is left.",
				trailing: you,
			}),
			ExplainedRow(h, {
				icon: "PullRequestIcon",
				title: "Remove the old tools",
				detail: "A second pull request, only if you want it.",
				trailing: who("Optional", false),
			}),
		]),
	)
}
