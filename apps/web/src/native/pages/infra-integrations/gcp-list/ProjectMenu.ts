// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** With two or more projects the title's chip picks one of them, or all (Effect UI), as the Foldkit `gcp/list/view-project-menu`. */
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Menu } from "@maple/views/kit/Menu"
import { MenuView } from "@maple/views/kit/MenuView"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import type { GcpProjectHealth } from "../../../../page/infra-integrations/gcp/list-model"
import { heroFieldChipClass } from "../../../../page/infra/kit/hero-chip"
import { HeroFieldChipParts } from "../../../kit/InfraIntegrationParts"
import { GcpListMessage as Msg, type H } from "./def"

export const ALL_PROJECTS = "__all__"
export const MANAGE_CONNECTIONS = "manage-connections"
const MENU_ID = "gcp-project-menu"

const healthText = (health: GcpProjectHealth | undefined) =>
	health === undefined || health.tone === "ok" || health.tone === "neutral"
		? "text-muted-foreground"
		: TONE_TEXT[health.tone]

const ProjectItem = (h: H, project: string, counts: string, health: GcpProjectHealth | undefined) => [
	HStack(h, { gap: "2", align: "start", as: "span" }).children(
		HStack(h, { align: "stretch", as: "span", className: "mt-1.5 w-1.5 shrink-0" }).children(
			...(health === undefined ? [] : [StatusDot(h, { tone: health.tone })]),
		),
		VStack(h, { as: "span" }).children(
			Typography(h, { mono: true }).children(project),
			h.span
				.class(cn("text-3xs", healthText(health)))
				.children(...(health === undefined ? [counts] : [counts, ` · ${health.message}`])),
		),
	),
]

export type ProjectMenuOptions = Readonly<{
	projects: ReadonlyArray<string>
	/** What each project holds: "9 services · 2 databases". */
	counts: (project: string) => string
	health: ReadonlyMap<string, GcpProjectHealth>
	/** A project, or undefined for all of them. */
	value: string | undefined
}>

export const ProjectMenu = (h: H, options: ProjectMenuOptions) => {
	const { value } = options
	return Menu(h, {
		key: MENU_ID,
		props: { id: MENU_ID, align: "start" },
		onEmit: (event) =>
			event._tag === "SelectedRadio"
				? Msg.SelectedProject({ project: event.value === ALL_PROJECTS ? undefined : event.value })
				: event._tag === "SelectedItem" && event.value === MANAGE_CONNECTIONS
					? Msg.ClickedManageConnections()
					: undefined,
		view: (menu) =>
			MenuView(h, menu, {
				className: "min-w-80",
				// Two radio groups around the separator.
				entries: [
					{
						_tag: "RadioGroup",
						items: [
							{ value: ALL_PROJECTS, label: "All projects", isChecked: value === undefined },
						],
					},
					{ _tag: "Separator" },
					{
						_tag: "RadioGroup",
						items: Arr.map(options.projects, (project) => ({
							value: project,
							label: project,
							isChecked: value === project,
							content: ProjectItem(
								h,
								project,
								options.counts(project),
								options.health.get(project),
							),
						})),
					},
					{ _tag: "Separator" },
					{ _tag: "Item", value: MANAGE_CONNECTIONS, label: "Manage connections" },
				],
				toView: ({ trigger, withTrigger }) =>
					h.span.class("contents").children(
						withTrigger(
							trigger(
								Pressable(h, { className: heroFieldChipClass(true) })
									.attr("tabindex", "0")
									.children(
										...HeroFieldChipParts(
											h,
											value === undefined
												? {
														label: "projects",
														value: `All ${options.projects.length}`,
														isValueFirst: true,
														isPicker: true,
													}
												: { label: "", value, isPicker: true },
										),
									),
							),
						),
					),
			}),
	})
}
