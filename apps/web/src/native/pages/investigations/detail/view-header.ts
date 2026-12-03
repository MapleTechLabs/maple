// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The investigation header: its title, the status actions and handoff, and the tab strip. */
import type { AiCardGate } from "@maple/domain/billing"
import type { V2Investigation } from "@maple/domain/http/v2"
import {
	canRestartInvestigation,
	MANUAL_INVESTIGATION_TRANSITIONS,
} from "@maple/domain/investigation-lifecycle"
import type { Html } from "@effect/ui/html"
import {
	AGENT_TARGET_LABEL,
	AGENT_TARGETS,
	type AgentTarget,
	agentDeepLink,
	type HandoffInput,
} from "@maple/web-data/investigations/agent-handoff"
import {
	investigationHeadline,
	investigationScope,
	investigationSeverity,
} from "@maple/web-data/investigations/display"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Menu } from "@maple/views/kit/Menu"
import { type MenuEntry, MenuView } from "@maple/views/kit/MenuView"
import { splitButtonClass } from "@maple/views/kit/SplitButton"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { AppRoute, hrefOf } from "../../../../route"
import { AiCardAction } from "../../../kit/AiCardGate"
import { DetailActions, DetailTitle } from "../../../kit/DetailHeader"
import { investigationKindLabel, InvestigationStatusBadge } from "../../../kit/InvestigationMarks"
import { LinkTabStrip } from "../../../kit/LinkTabStrip"
import { SeverityBadge } from "../../../kit/IssueSeverity"
import type { Tab } from "./derive"

export const AGENT_ICON = {
	"claude-code": "ClaudeIcon",
	cursor: "CursorIcon",
	vscode: "VsCodeIcon",
} as const satisfies Record<AgentTarget, "ClaudeIcon" | "CursorIcon" | "VsCodeIcon">

export const TitleContent = <M>(h: Html.H<M>, investigation: V2Investigation) => {
	const scope = investigationScope(investigation)
	const severity = investigationSeverity(investigation)
	return DetailTitle(h, {
		kind: ["Investigation", investigationKindLabel(investigation.subject)],
		title: [investigationHeadline(investigation)],
		meta: [
			InvestigationStatusBadge(h, investigation.status),
			...(severity === null ? [] : [SeverityBadge(h, severity)]),
			...(scope
				? [
						h.span
							.attrs({
								title: scope,
								class: "min-w-0 max-w-[28rem] truncate text-sm text-muted-foreground",
							})
							.children(scope),
					]
				: []),
		],
	})
}

/** What the header's primary button does: "restart" is a new AI run (Run again, Reopen). */
export const primaryKind = (investigation: V2Investigation): "resolve" | "restart" =>
	investigation.status === "failed" ||
	investigation.status === "inconclusive" ||
	investigation.status === "resolved"
		? "restart"
		: "resolve"

const MenuTrigger = <M>(
	h: Html.H<M>,
	label: string,
	className: string | undefined,
	icon: "DotsVerticalIcon" | "ChevronDownIcon",
) =>
	Button(h, { variant: "outline", size: "icon-sm", className, slot: "dropdown-menu-trigger" }, [
		icon === "ChevronDownIcon" ? Icon(h, icon, { className: "size-3.5" }) : Icon(h, icon),
	]).attr("aria-label", label)

export type HandoffOptions<M> = Readonly<{
	target: AgentTarget
	input: HandoffInput
	onPick: (value: string) => M
}>

/**
 * "Fix in Claude Code": the diagnosis as a prompt in the reader's own coding agent, in one click.
 * The chevron picks another agent (remembered) or copies the prompt.
 */
export const HandoffButton = <M>(h: Html.H<M>, options: HandoffOptions<M>) => {
	const label = AGENT_TARGET_LABEL[options.target]
	const entries: ReadonlyArray<MenuEntry<M>> = [
		{ _tag: "Label", label: "Open the fix in" },
		...Arr.map(AGENT_TARGETS, (value): MenuEntry<M> => ({
			_tag: "Item",
			value,
			label: AGENT_TARGET_LABEL[value],
			icon: AGENT_ICON[value],
		})),
		{ _tag: "Separator" },
		{ _tag: "Item", value: "copy", label: "Copy prompt", icon: "CopyIcon" },
	]
	return HStack(h, { align: "stretch" }).children(
		LinkButton(
			h,
			{
				variant: "outline",
				size: "sm",
				href: agentDeepLink(options.target, options.input),
				className: splitButtonClass("lead"),
			},
			// A phone keeps "Fix" so the status actions still fit beside it.
			[
				Icon(h, AGENT_ICON[options.target]),
				Typography(h, { as: "span" }).children(
					"Fix",
					Typography(h, { as: "span", className: "max-sm:hidden" }).children(` in ${label}`),
				),
			],
		).attrs({
			"aria-label": `Fix in ${label}`,
			title: `Opens ${label} with the diagnosis filled in. Nothing runs until you send it.`,
		}),
		Menu(h, {
			key: "investigation-handoff",
			props: { id: "investigation-handoff", align: "end" },
			onEmit: (event) => (event._tag === "SelectedItem" ? options.onPick(event.value) : undefined),
			view: (menu) =>
				MenuView(h, menu, {
					entries,
					className: "min-w-44",
					toView: ({ trigger, withTrigger }) =>
						h.span
							.class("contents")
							.children(
								withTrigger(
									trigger(
										MenuTrigger(
											h,
											"Choose a coding agent",
											splitButtonClass("tail", "outline"),
											"ChevronDownIcon",
										),
									),
								),
							),
				}),
		}),
	)
}

/** One proposed action handed to the reader's agent, from the action sheet. */
export const FocusedHandoffLink = <M>(h: Html.H<M>, target: AgentTarget, input: HandoffInput) =>
	LinkButton(
		h,
		{ variant: "outline", size: "sm", href: agentDeepLink(target, input), className: "gap-1.5" },
		[Icon(h, AGENT_ICON[target]), `Do this in ${AGENT_TARGET_LABEL[target]}`],
	).attr(
		"title",
		`Opens ${AGENT_TARGET_LABEL[target]} with this action and the diagnosis filled in. Nothing runs until you send it.`,
	)

export type HeaderActionsOptions<M> = Readonly<{
	isBusy: boolean
	aiCardGate: AiCardGate | null
	handoff: HandoffOptions<M> | null
	onPrimary: M
	onPick: (value: string) => M
}>

/** The status's primary verb, and the overflow menu. */
export const HeaderActions = <M>(
	h: Html.H<M>,
	investigation: V2Investigation,
	options: HeaderActionsOptions<M>,
) => {
	const status = investigation.status
	const { isBusy, aiCardGate } = options
	// The server's own rules: a run in flight can be neither resolved nor restarted.
	const canResolve = MANUAL_INVESTIGATION_TRANSITIONS[status].includes("resolved")
	const canRestart = canRestartInvestigation({ status, startedAt: investigation.started_at })
	const primary =
		status === "failed" || status === "inconclusive"
			? { label: "Run again", variant: "default" as const }
			: status === "resolved"
				? { label: "Reopen", variant: "outline" as const }
				: { label: "Resolve", variant: "default" as const }
	const primaryAllowed = status === "diagnosed" || status === "investigating" ? canResolve : canRestart
	const entries: ReadonlyArray<MenuEntry<M>> = [
		{
			_tag: "Item",
			value: "restart",
			label: "Run again",
			icon: "ArrowPathIcon",
			// A new AI run: while it waits on a card, the header's billing link is the way on.
			isDisabled: isBusy || !canRestart || aiCardGate !== null,
		},
		...(status === "resolved"
			? []
			: [
					{
						_tag: "Item" as const,
						value: "resolve",
						label: "Mark resolved",
						isDisabled: isBusy || !canResolve,
					},
				]),
	]
	return DetailActions(h).children(
		HStack(h, { gap: "2" }).children(
			options.handoff === null ? null : HandoffButton(h, options.handoff),
			// Run again and Reopen start a new AI run: while it waits on a card, the button asks for one.
			aiCardGate !== null && primaryKind(investigation) === "restart"
				? AiCardAction(h, aiCardGate)
				: Button(h, { size: "sm", variant: primary.variant, isDisabled: isBusy || !primaryAllowed }, [
						primary.label,
					]).on("click", options.onPrimary),
			Menu(h, {
				key: "investigation-actions",
				props: { id: "investigation-actions", align: "end" },
				onEmit: (event) => (event._tag === "SelectedItem" ? options.onPick(event.value) : undefined),
				view: (menu) =>
					MenuView(h, menu, {
						entries,
						toView: ({ trigger, withTrigger }) =>
							h.span
								.class("contents")
								.children(
									withTrigger(
										trigger(
											MenuTrigger(
												h,
												"More investigation actions",
												undefined,
												"DotsVerticalIcon",
											),
										),
									),
								),
					}),
			}),
		),
	)
}

const TABS: ReadonlyArray<{ value: Tab; label: string }> = [
	{ value: "overview", label: "Overview" },
	{ value: "evidence", label: "Evidence" },
	{ value: "chat", label: "Chat" },
	{ value: "transcript", label: "Transcript" },
]

/** Links, so the open tab is in the URL; Evidence only when there is some. */
export const Tabs = <M>(h: Html.H<M>, investigation: V2Investigation, active: Tab) => {
	const evidenceCount = investigation.report?.evidence.length ?? 0
	return LinkTabStrip(
		h,
		"Investigation sections",
		Arr.map(
			Arr.filter(TABS, (tab) => tab.value !== "evidence" || evidenceCount > 0),
			(tab) => ({
				key: tab.value,
				href: hrefOf(
					AppRoute.Investigation({
						id: investigation.id,
						search: tab.value === "overview" ? {} : { tab: tab.value },
					}),
				),
				label: tab.label,
				count: tab.value === "evidence" ? evidenceCount : undefined,
				isCurrent: tab.value === active,
				isRouteActive: tab.value === active,
			}),
		),
	)
}
