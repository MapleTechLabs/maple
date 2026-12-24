/** The migration page: its header, the box for what happens now, and the parts each step shows. */
import type { V2Migration } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { AnswerTrail } from "@maple/views/kit/AnswerTrail"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { DocsLink } from "@maple/views/kit/DocsLink"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { PageTitle } from "@maple/views/kit/PageLayout"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { SkeletonBlock } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"
import { DashboardPage } from "../../kit/DashboardPage"
import type { MigrationQueries, PageState } from "./def"
import { isOpen, stepPosition, trailSteps } from "./derive"
import { HELP_LINKS } from "./help"
import { type MigrationConfirm, MigrationMessage } from "./messages"
import { MIGRATION_GUIDE_URL, promptSentence } from "./prompt"
import { BeforeRemovalPanel, LeftPanel, ResultPanel } from "./view-check"
import { DataPanel, SetupPanel } from "./view-import"
import { NowBox } from "./view-now"
import { ChangeButton, type H, type Part } from "./view-parts"
import { PlanPanel, ServicesPanel, ToolsPanel } from "./view-plan"
import { KeepGoingPanel, OutcomePanels, ProblemsPanel } from "./view-report"
import { OpenSheet } from "./view-sheets"
import {
	ActivityPanel,
	CannotMovePanel,
	OtherRepositoryPanel,
	PlannedUsagePanel,
	RemovalFactsPanel,
	StartFactsPanel,
	UsagePanel,
	WhatHappensPanel,
} from "./view-side"

type Panels = ReadonlyArray<Part | false | null>
type Layout = Readonly<{ main: Panels; side: Panels }>

const START: (h: H) => Layout = (h) => ({ main: [WhatHappensPanel(h)], side: [StartFactsPanel(h)] })

/** What the page shows beside the box for what happens now. A stopped migration keeps its step's parts. */
const layoutOf = (h: H, state: PageState, migration: V2Migration): Layout => {
	const { step, code } = migration.next_step
	const activity = ActivityPanel(h, state, migration)
	if (code === "finished")
		return {
			main: [OutcomePanels(h, migration), ResultPanel(h, migration), ProblemsPanel(h, migration)],
			side: [UsagePanel(h, migration), KeepGoingPanel(h, migration), activity],
		}
	switch (step) {
		case "connect":
			return START(h)
		case "find":
			return {
				main: [
					migration.tools.length > 0 && ToolsPanel(h, migration),
					migration.services.length > 0 && ServicesPanel(h, state, migration, false),
					migration.tools.length === 0 && migration.services.length === 0 && WhatHappensPanel(h),
				],
				side: [activity, migration.stopped_at === null && OtherRepositoryPanel(h, state)],
			}
		case "plan": {
			const isMerged = code === "waiting_for_data" || code === "nothing_arrived"
			return {
				main: [
					isMerged && ServicesPanel(h, state, migration, true),
					PlanPanel(h, state, migration),
					!isMerged && ServicesPanel(h, state, migration, false),
				],
				side: [PlannedUsagePanel(h, migration), activity],
			}
		}
		case "import":
			// Nothing is imported yet: the plan is still the thing to look at, and to change.
			if (code === "add_card" && migration.import_started_at === null)
				return {
					main: [PlanPanel(h, state, migration), ServicesPanel(h, state, migration, true)],
					side: [PlannedUsagePanel(h, migration), activity],
				}
			return {
				main: [
					code === "add_card" && PlanPanel(h, state, migration),
					DataPanel(h, migration),
					ServicesPanel(h, state, migration, true),
					SetupPanel(h, migration),
				],
				side: [UsagePanel(h, migration), activity],
			}
		case "check":
			return {
				main: [
					LeftPanel(h, migration),
					// Before the first comparison there is no result to show.
					migration.check_started_at === null
						? SetupPanel(h, migration)
						: ResultPanel(h, migration),
					DataPanel(h, migration),
				],
				side: [CannotMovePanel(h, migration), activity],
			}
		case "remove":
			return {
				main: [
					BeforeRemovalPanel(h, migration),
					LeftPanel(h, migration),
					ResultPanel(h, migration),
					ProblemsPanel(h, migration),
				],
				side: [RemovalFactsPanel(h, migration), CannotMovePanel(h, migration), activity],
			}
	}
}

/** The main column and the one beside it, which goes under it where the page is narrow. */
const Columns = (h: H, layout: Layout) =>
	h.div
		.class("grid grid-cols-1 items-start gap-6 @6xl/page:grid-cols-[minmax(0,1fr)_21.75rem]")
		.children(
			VStack(h, { gap: "6", className: "min-w-0" }).children(...layout.main),
			h.div
				.class(
					"grid min-w-0 grid-cols-1 items-start gap-6 @3xl/page:grid-cols-2 @6xl/page:grid-cols-1",
				)
				.children(...layout.side),
		)

const HELP_PREFIX = "help:"

const moreEntries = (canChange: boolean): ReadonlyArray<MenuEntry<MigrationMessage>> => [
	...(canChange
		? [
				{
					_tag: "Item",
					value: "prompt",
					label: "Copy a prompt for another agent",
					icon: "CopyIcon",
				} as const,
				{ _tag: "Separator" } as const,
			]
		: []),
	{
		_tag: "Group",
		label: "Reach out to us",
		entries: Arr.map(HELP_LINKS, (link) => ({
			_tag: "Item" as const,
			value: `${HELP_PREFIX}${link.href}`,
			label: link.label,
			icon: link.icon,
		})),
	},
	...(canChange
		? [
				{ _tag: "Separator" } as const,
				{
					_tag: "Item",
					value: "stop",
					label: "Stop the migration",
					icon: "XmarkIcon",
					variant: "destructive",
				} as const,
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
		case "stop":
			return MigrationMessage.AskedConfirm({ confirm: { _tag: "Stop" } })
		default:
			return Option.getOrUndefined(
				Option.map(
					Arr.findFirst(HELP_LINKS, (link) => value === `${HELP_PREFIX}${link.href}`),
					({ href }) => MigrationMessage.ClickedHelp({ href }),
				),
			)
	}
}

const Actions = (h: H, state: PageState, migration: V2Migration) => {
	const { code } = migration.next_step
	// An import that was done can only be paused while files of a late service wait for it.
	const canPause =
		code === "importing" ||
		// A stuck agent does not hold up what it has sent.
		(code === "agent_stuck" && migration.import_state === "running") ||
		(migration.import_state !== "done" &&
			(code === "uploading" || code === "services_going_live" || code === "waiting_for_last_day"))
	// Another step may come before the paused import, such as a tool that is still being read.
	const canResume = migration.import_state === "paused" && code !== "import_paused" && isOpen(migration)
	return HStack(h, { gap: "2" }).children(
		canResume &&
			ChangeButton(h, state, {
				label: "Continue import",
				icon: "MediaPlayIcon",
				kind: "resume",
				message: MigrationMessage.ClickedChange({ kind: "resume", change: { import: "resume" } }),
				variant: "outline",
				size: "sm",
			}),
		canPause &&
			ChangeButton(h, state, {
				label: "Pause import",
				icon: "MediaPauseIcon",
				kind: "pause",
				message: MigrationMessage.ClickedChange({ kind: "pause", change: { import: "pause" } }),
				variant: "outline",
				size: "sm",
			}),
		RowActionsMenu(h, {
			key: "migration-more",
			id: "migration-more",
			label: "More",
			contentClassName: "min-w-56",
			entries: moreEntries(isOpen(migration) && Policy.can(state.grants, "integrations:manage")),
			onEmit: (event) => (event._tag === "SelectedItem" ? pickedMore(event.value) : undefined),
		}),
	)
}

/** The title over the trail, with the actions beside it on every width. */
const Header = (h: H, state: PageState, migration: V2Migration) =>
	HStack(h, { gap: "3", align: "start", justify: "between", wrap: true }).children(
		VStack(h, { gap: "2", shrink: true }).children(
			PageTitle(h, { leading: "row" }).children("Migration to Maple"),
			AnswerTrail(h, {
				steps: trailSteps(migration),
				label: "Migration steps",
				className: "hidden @2xl/page:flex",
			}),
			migration.next_step.code !== "finished" &&
				Typography(h, { size: "xs", tone: "muted", className: "@2xl/page:hidden" }).children(
					stepPosition(migration.next_step.step),
				),
		),
		Actions(h, state, migration),
	)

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

/** Before the first prompt. */
export const StartPage = (h: H, state: PageState) =>
	DashboardPage(
		h,
		{
			title: "Migrate to Maple",
			description:
				"Your coding agent finds the tools you use today and moves them over. You follow every step on this page.",
			actions: DocsLink(h, MIGRATION_GUIDE_URL),
		},
		[Columns(h, { ...START(h), main: [NowBox(h, state, null), ...START(h).main] })],
	)

export const FollowPage = (h: H, state: PageState, migration: V2Migration, queries: MigrationQueries) => {
	const layout = layoutOf(h, state, migration)
	return DashboardPage(h, { titleContent: Header(h, state, migration) }, [
		Columns(h, { ...layout, main: [NowBox(h, state, migration), ...layout.main] }),
		OpenSheet(h, state, migration, queries),
		Question(h, state, migration),
	])
}

export const LoadingPage = (h: H) =>
	DashboardPage(h, { title: "Migration to Maple" }, [
		h.div.attrs({ "aria-busy": "true", "aria-label": "Loading the migration" }).children(
			Columns(h, {
				main: [SkeletonBlock(h, { height: "24" }), SkeletonBlock(h, { height: "48" })],
				side: [SkeletonBlock(h, { height: "48" })],
			}),
		),
	])
