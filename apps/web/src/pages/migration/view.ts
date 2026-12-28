/** The migration page: its header, the box for what happens now, and the parts each step shows. */
import type { V2Migration } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { Panel } from "@maple/views/kit/Panel"
import { PageTitle } from "@maple/views/kit/PageLayout"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { SkeletonBlock } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TabsView } from "@maple/views/kit/Tabs"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, Schema } from "effect"
import { DashboardPage } from "../../kit/DashboardPage"
import { TabStripLoading } from "../../kit/InfraIntegrationParts"
import type { MigrationQueries, PageState } from "./def"
import { FINISH_TAB, isOpen, openPrompt, openStepOf, type StepTab, stepTabs } from "./derive"
import { HELP_ENTRIES } from "./help"
import { type MigrationConfirm, MigrationMessage, TrailStep } from "./messages"
import { CODE_NOTE, MIGRATION_GUIDE_URL, promptSentence } from "./prompt"
import { ReviewRows } from "./view-check"
import { itemsOf } from "./reads"
import { HistoryChoice, ImportProgress } from "./view-history"
import { NowBox, PromptPreview } from "./view-now"
import { hasResults, onlyAlertDetail } from "./results"
import { CopyPromptButton, type H, type Part } from "./view-parts"
import { PastStep } from "./view-past"
import { OpenSheet } from "./view-sheets"
import { ResultsPanel } from "./view-results"
import { ToolsPanel } from "./view-tools"
import { nowText } from "./words"

/** What the step is about, inside the box that says what happens now. */
const bodyOf = (
	h: H,
	state: PageState,
	migration: V2Migration,
	queries: MigrationQueries,
): Part | false | null => {
	const { step, code } = migration.next_step
	switch (code) {
		case "choose_history":
		case "add_card":
			return HistoryChoice(h, state, migration)
		case "review_check":
			return ReviewRows(h, migration, queries.differing)
		default:
			return step === "history" && migration.import_approved_at !== null && ImportProgress(h, migration)
	}
}

const isTrailStep = Schema.is(TrailStep)

const moreEntries = (canChange: boolean, canFinish: boolean): ReadonlyArray<MenuEntry<MigrationMessage>> => [
	...(canChange
		? [
				{
					_tag: "Item",
					value: "prompt",
					label: "Copy agent prompt",
					icon: "CopyIcon",
				} as const,
				{ _tag: "Separator" } as const,
			]
		: []),
	...Arr.map(HELP_ENTRIES, ({ href, label, icon }) => ({
		_tag: "Item" as const,
		value: href,
		label,
		icon,
	})),
	...(canChange
		? [
				{ _tag: "Separator" } as const,
				canFinish
					? ({
							_tag: "Item",
							value: "finish",
							label: "Finish and keep the old tools",
							icon: "CircleCheckIcon",
						} as const)
					: ({
							_tag: "Item",
							value: "stop",
							label: "Stop migration",
							icon: "CircleXmarkIcon",
							variant: "destructive",
						} as const),
			]
		: []),
]

const pickedMore = (value: string): MigrationMessage | undefined => {
	switch (value) {
		case "prompt":
			return MigrationMessage.ClickedCopy({
				source: "menu",
				sentence: promptSentence({ _tag: "Continue" }),
			})
		case "finish":
			return MigrationMessage.ClickedChange({ kind: "finish", change: { end: "finish" } })
		case "stop":
			return MigrationMessage.AskedConfirm({ confirm: { _tag: "Stop" } })
		default:
			return Option.getOrUndefined(
				Option.map(
					Arr.findFirst(HELP_ENTRIES, ({ href }) => value === href),
					({ href }) => MigrationMessage.ClickedHelp({ href }),
				),
			)
	}
}

const Actions = (h: H, state: PageState, migration: V2Migration) =>
	RowActionsMenu(h, {
		key: "migration-more",
		id: "migration-more",
		label: "More migration actions",
		contentClassName: "min-w-52",
		entries: moreEntries(
			isOpen(migration) && Policy.can(state.grants, "integrations:manage"),
			migration.next_step.step === "remove",
		),
		onEmit: (event) => (event._tag === "SelectedItem" ? pickedMore(event.value) : undefined),
	})

/** Where a step stands, before its name. */
const StepMark = (h: H, migration: V2Migration, state: StepTab["state"]) => {
	switch (state) {
		case "done":
			return Icon(h, "CheckIcon", { size: 14, className: "text-severity-info" })
		case "blocked":
			return Icon(h, "AlertWarningIcon", { size: 14, className: "text-severity-warn" })
		case "current":
			return StatusDot(h, { tone: isOpen(migration) ? "live" : "neutral" })
		case "next":
			return null
	}
}

/** The steps as the page's tabs: a done one opens what happened in it. */
const StepTabs = (h: H, { model }: PageState, migration: V2Migration) => {
	const steps = stepTabs(migration)
	const now = Arr.findFirst(steps, ({ state }) => state === "current" || state === "blocked")
	const stateOf = (value: string) =>
		Option.getOrUndefined(Arr.findFirst(steps, (step) => step.value === value))?.state ?? "next"
	return TabsView(h, {
		key: "migration-steps",
		idBase: 0,
		values: Arr.map(steps, ({ value }) => value),
		labels: Arr.map(steps, ({ label }) => label),
		selected:
			openStepOf(model, migration) ??
			Option.match(now, { onNone: () => FINISH_TAB, onSome: ({ value }) => value }),
		variant: "underline",
		wrapList: (list) => h.div.class("border-b").children(list),
		ariaLabel: "Migration steps",
		tabContent: (value, label) => {
			const state = stateOf(value)
			// What the mark says, for a screen reader.
			const word = state === "done" ? " (done)" : state === "blocked" ? " (needs a fix)" : null
			return [
				...Arr.fromNullishOr(StepMark(h, migration, state)),
				label,
				...(word === null ? [] : [h.span.class("sr-only").children(word)]),
			]
		},
		lockedReason: (value) => (stateOf(value) === "next" ? "Not started yet" : undefined),
		panel: () => undefined,
		onSelect: (value) =>
			MigrationMessage.PickedStep({
				step: stateOf(value) === "done" && isTrailStep(value) ? value : null,
			}),
	})
}

const CONFIRM_ID = "migration-confirm"

/** What a question says and what a yes changes. */
const questionOf = (confirm: MigrationConfirm) => {
	switch (confirm._tag) {
		case "Stop":
			return {
				title: "Stop the migration?",
				description:
					"Your agent can no longer send anything, and the import ends with the day it is on. What is in Maple stays, and so does its usage.",
				confirmLabel: "Stop the migration",
				cancelLabel: "Keep going",
				tone: "destructive",
				kind: "stop",
				change: { end: "stop" },
			} as const
		case "SkipTool":
			return {
				title: `Leave ${confirm.name} out?`,
				description:
					"Nothing of it moves to Maple. This page can't take it back. To move it after all, ask your agent.",
				confirmLabel: `Leave ${confirm.name} out`,
				cancelLabel: "Cancel",
				tone: "default",
				kind: "skip_tool",
				change: { skip_tool: confirm.tool },
			} as const
		case "SkipService":
			return {
				title: `Go on without ${confirm.service}?`,
				description:
					"The migration no longer waits for its data. This page can't take it back. When the service sends to Maple later, its new data still arrives.",
				confirmLabel: "Go on without it",
				cancelLabel: "Cancel",
				tone: "default",
				kind: "skip_service",
				change: { skip_service: confirm.service },
			} as const
	}
}

const Question = (h: H, { model }: PageState, migration: V2Migration) => {
	// Someone else may have ended that migration and started this one meanwhile.
	if (model.confirm === null || model.confirm.migrationId !== migration.id) return null
	const { kind, change, ...words } = questionOf(model.confirm.question)
	return ConfirmDialog(h, {
		...words,
		id: CONFIRM_ID,
		open: true,
		onClose: MigrationMessage.DismissedConfirm(),
		isPending: model.pending === kind,
		isConfirmDisabled: model.pending !== null,
		onConfirm: MigrationMessage.ClickedChange({ kind, change }),
	})
}

const AGENTS = [
	{ name: "Claude Code", icon: "ClaudeIcon", className: "text-brand-claude" },
	{ name: "Codex", icon: "OpenAiIcon", className: "text-foreground" },
	{ name: "Cursor", icon: "CursorLogoIcon", className: "text-foreground" },
	{ name: "OpenCode", icon: "OpenCodeIcon", className: "text-foreground" },
] as const satisfies ReadonlyArray<Readonly<{ name: string; icon: IconName; className: string }>>

/** Before the first prompt: one thing to do. */
export const StartPage = (h: H, state: PageState) => {
	const { title, detail, main } = nowText("copy_prompt", null, state.clock)
	const sentence = promptSentence({ _tag: "Move" })
	return DashboardPage(h, { titleContent: h.span.class("sr-only").children("Migrate to Maple") }, [
		VStack(h, { gap: "8", className: "mx-auto w-full max-w-160 pt-[12vh] pb-10" }).children(
			VStack(h, { gap: "2", align: "center", className: "text-center" }).children(
				PageTitle(h).children("Migrate to Maple"),
				Typography(h, { as: "p", size: "sm", tone: "muted", className: "text-pretty" }).children(
					`${title}. ${detail ?? ""}`,
				),
			),
			Panel(h, { divided: true }).children(
				PromptPreview(h, openPrompt(state.model, null), sentence),
				HStack(h, {
					gap: "3",
					justify: "between",
					wrap: true,
					className: "py-2.5 ps-4 pe-2.5 @2xl/page:ps-4.5",
				}).children(
					Typography(h, { size: "xs", tone: "muted" }).children(CODE_NOTE),
					HStack(h, { gap: "3", wrap: true }).children(
						DocsLink(h, MIGRATION_GUIDE_URL),
						main?._tag === "Copy" &&
							CopyPromptButton(h, state, {
								source: "now",
								label: main.label,
								onCopy: MigrationMessage.ClickedCopy({ source: "now", sentence }),
								variant: "default",
							}),
					),
				),
			),
			HStack(h, { gap: "6", justify: "center", wrap: true }).children(
				...Arr.map(AGENTS, ({ name, icon, className }) =>
					HStack(h, { gap: "2" }).children(
						Icon(h, icon, { size: 18, className: `shrink-0 ${className}` }),
						Typography(h, { size: "ui", tone: "muted" }).children(name),
					),
				),
				Typography(h, { size: "ui", tone: "muted" }).children("or any other"),
			),
		),
	])
}

export const FollowPage = (h: H, state: PageState, migration: V2Migration, queries: MigrationQueries) => {
	const open = openStepOf(state.model, migration)
	return DashboardPage(
		h,
		{
			// The actions stay beside the title on a phone too.
			titleContent: HStack(h, { gap: "3", justify: "between" }).children(
				PageTitle(h, { leading: "row" }).children("Migration to Maple"),
				Actions(h, state, migration),
			),
			tabs: StepTabs(h, state, migration),
		},
		[
			VStack(h, { gap: "6", className: "min-w-0" }).children(
				...(open === null
					? [
							NowBox(
								h,
								state,
								migration,
								bodyOf(h, state, migration, queries),
								onlyAlertDetail(migration, itemsOf(queries.compared), state.clock),
							),
							hasResults(migration) && ResultsPanel(h, state, migration, queries),
							migration.next_step.step === "find" &&
								migration.tools.length > 0 &&
								ToolsPanel(h, state, migration, queries.toolItems),
						]
					: [PastStep(h, state, migration, open, queries)]),
			),
			OpenSheet(h, state, migration, queries),
			Question(h, state, migration),
		],
	)
}

export const LoadingPage = (h: H) =>
	DashboardPage(h, { title: "Migration to Maple", tabs: TabStripLoading(h) }, [
		h.div
			.attrs({ "aria-busy": "true", "aria-label": "Loading the migration" })
			.children(
				VStack(h, { gap: "6" }).children(
					SkeletonBlock(h, { height: "24" }),
					SkeletonBlock(h, { height: "48" }),
				),
			),
	])
