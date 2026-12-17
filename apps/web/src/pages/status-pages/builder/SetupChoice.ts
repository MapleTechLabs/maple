// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { DEFAULT_STATUS_PAGE_THEME, resolveStatusPageTheme } from "@maple/domain/status-page"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import { newStatusPageHref } from "../api"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { LinkButton } from "@maple/views/kit/Button"
import { previewColors } from "../shared/Look"
import { styleText } from "@maple/views/kit/style-text"
import { Badge } from "@maple/views/kit/Display"
import { Grid } from "@maple/views/kit/Grid"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"

// `/status-pages/new` before a method is picked: the agent and the dashboard as two cards, each
// with a picture of what that path looks like, and what both end with.

/** A path's picture, the same height in both cards so their titles line up. */
const previewPane = <M>(h: Html.H<M>, children: ReadonlyArray<View.Content<M>>) =>
	h.div
		.class("m-2 h-52 overflow-hidden rounded-lg border bg-surface-sunken")
		.attr("aria-hidden", "true")
		.children(children)

const AGENT_STEPS: ReadonlyArray<{ label: string; detail: string; isDone: boolean }> = [
	{ label: "Connected the Maple MCP", detail: "", isDone: true },
	{ label: "Found 4 public endpoints", detail: "api, app, ingest, docs", isDone: true },
	{ label: "Created 4 uptime monitors", detail: "60s interval", isDone: true },
	{ label: "Matched the page to your brand", detail: "#5B5BD6 · Inter · logo.svg", isDone: true },
	{ label: "Waiting for your approval", detail: "status.acme.com", isDone: false },
]

/** An agent's transcript as it sets the page up. */
const agentTranscript = <M>(h: Html.H<M>) =>
	VStack(h, { gap: "2.5", className: "p-3 font-mono text-xs" }).children(
		HStack(h, { gap: "2", className: "border-b pb-2 text-muted-foreground" }).children(
			Icon(h, "SquareTerminalIcon", { size: 14 }),
			"claude · acme-web",
		),
		Typography(h, { tone: "foreground", as: "p" }).children(
			"> Set up a status page for this project on Maple…",
		),
		VStack(h, { gap: "1.5" }).children(
			Arr.map(AGENT_STEPS, (step) =>
				HStack(h, { gap: "2", shrink: true })
					.key(step.label)
					.children(
						Icon(h, step.isDone ? "CheckIcon" : "CircleIcon", {
							size: 12,
							className: cn("shrink-0", step.isDone ? "text-success" : "text-warning"),
						}),
						Typography(h, { tone: "foreground", className: "shrink-0" }).children(step.label),
						Typography(h, { tone: "muted", truncate: true }).children(step.detail),
					),
			),
		),
	)

const BUILDER_FIELDS: ReadonlyArray<{ label: string; value: string }> = [
	{ label: "Name", value: "Acme Status" },
	{ label: "Components", value: "API, Dashboard +2" },
	{ label: "Theme", value: "Light · #5B5BD6" },
]

const PAGE_COMPONENTS: ReadonlyArray<{ name: string; uptime: string; degradedTick: number | null }> = [
	{ name: "API", uptime: "99.98%", degradedTick: null },
	{ name: "Dashboard", uptime: "99.98%", degradedTick: null },
	{ name: "Ingest", uptime: "99.91%", degradedTick: 21 },
]

const TICKS = Arr.range(0, 29)

const THEME = resolveStatusPageTheme(DEFAULT_STATUS_PAGE_THEME)
/** The default theme's light mode: the mini page stays light in the dark dashboard. */
const PAGE = THEME.light

/** A status page as visitors get it, in miniature. */
const miniStatusPage = <M>(h: Html.H<M>) =>
	VStack(h, { gap: "1.5", grow: true, shrink: true, className: "rounded-md border p-2.5" })
		.attr(
			"style",
			styleText({
				...previewColors(PAGE),
				backgroundColor: "var(--preview-bg)",
				borderColor: "var(--preview-line)",
				color: "var(--preview-fg)",
				fontFamily: THEME.fontStack,
			}),
		)
		.children(
			HStack(h, { gap: "1.5" }).children(
				h.span
					.class("size-2.5 rounded-xs")
					.attr("style", styleText({ backgroundColor: "var(--preview-fg)" })),
				Typography(h, { size: "2xs", weight: "semibold" }).children("Acme Status"),
			),
			Typography(h, { size: "3xs", weight: "medium", as: "div", className: "rounded-sm px-2 py-1" })
				.attr(
					"style",
					styleText({ backgroundColor: "var(--preview-ok)", color: "var(--preview-card)" }),
				)
				.children("All systems operational"),
			h.div
				.class("rounded-sm border")
				.attr(
					"style",
					styleText({ backgroundColor: "var(--preview-card)", borderColor: "var(--preview-line)" }),
				)
				.children(
					Arr.map(PAGE_COMPONENTS, (component, index) =>
						VStack(h, { gap: "1", className: cn("px-2 py-1", index > 0 && "border-t") })
							.key(component.name)
							.attr("style", styleText({ borderColor: "var(--preview-line)" }))
							.children(
								HStack(h, { justify: "between" }).children(
									Typography(h, { size: "3xs", weight: "medium" }).children(component.name),
									Typography(h, { size: "4xs", numeric: true })
										.attr("style", styleText({ color: "var(--preview-muted)" }))
										.children(component.uptime),
								),
								HStack(h, { align: "stretch", className: "h-2 gap-px" }).children(
									Arr.map(TICKS, (tick) =>
										h.span
											.class("flex-1 rounded-2xs")
											.key(String(tick))
											.attr(
												"style",
												styleText({
													backgroundColor:
														tick === component.degradedTick
															? "var(--preview-degraded)"
															: "var(--preview-ok)",
												}),
											),
									),
								),
							),
					),
				),
		)

/** The builder's form beside its live preview, in miniature. */
const miniBuilder = <M>(h: Html.H<M>) =>
	HStack(h, { gap: "3", align: "stretch", className: "h-full p-3" }).children(
		VStack(h, { gap: "2.5", className: "w-38 shrink-0" }).children(
			Arr.map(BUILDER_FIELDS, (field) =>
				VStack(h, { gap: "1" })
					.key(field.label)
					.children(
						Typography(h, { size: "3xs", tone: "muted" }).children(field.label),
						Typography(h, {
							size: "2xs",
							tone: "foreground",
							truncate: true,
							as: "div",
							className: "rounded-sm border bg-background px-2 py-1",
						}).children(field.value),
					),
			),
		),
		miniStatusPage(h),
	)

const chip = <M>(h: Html.H<M>, label: string) =>
	Badge(h, { variant: "meta", mono: true }).key(label).children(label)

const methodCard = <M>(
	h: Html.H<M>,
	options: Readonly<{
		isRecommended: boolean
		preview: View.Content<M>
		title: string
		description: string
		chips: ReadonlyArray<View.Content<M>>
		action: View.Content<M>
	}>,
) =>
	VStack(h, {
		className: cn(
			"overflow-hidden rounded-xl border bg-card shadow-raised",
			options.isRecommended && "border-primary",
		),
	}).children(
		options.preview,
		VStack(h, { gap: "3", grow: true, className: "px-5 pt-3 pb-5" }).children(
			HStack(h, { gap: "2", wrap: true }).children(
				Heading(h, { level: 2, variant: "card" }).children(options.title),
				options.isRecommended
					? [Badge(h, { variant: "live", pill: true }).children("Recommended")]
					: [],
			),
			Typography(h, { size: "ui", tone: "muted", as: "p", className: "font-prose" }).children(
				options.description,
			),
			HStack(h, { gap: "1.5", wrap: true }).children(options.chips),
			options.action,
		),
	)

const OUTCOMES: ReadonlyArray<string> = [
	"Uptime monitors behind every component",
	"A page in your brand",
	"Your own domain, with TLS",
]

/** The two ways to set a page up, and what both end with. */
export const MethodChoice = <M>(h: Html.H<M>) =>
	VStack(h, { gap: "5", className: "max-w-5xl" }).children(
		Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
			"Choose who does the setup. Either way, nothing is public until you approve publishing it.",
		),
		Grid(h, { sm: 2, gap: "4" }).children(
			methodCard(h, {
				isRecommended: true,
				preview: previewPane(h, [agentTranscript(h)]),
				title: "Let your coding agent set it up",
				description:
					"Paste one prompt into your agent. It reads your repo, proposes monitors, a look and a domain, and asks you before each step.",
				chips: [
					chip(h, "Maple MCP"),
					chip(h, "Terraform"),
					chip(h, "Alchemy"),
					Typography(h, { size: "2xs", tone: "muted", mono: true })
						.key("caption")
						.children("your agent asks which"),
				],
				action: LinkButton(h, { href: newStatusPageHref("agent"), className: "mt-auto w-full" }, [
					"Get the prompt",
					Icon(h, "ArrowRightIcon"),
				]),
			}),
			methodCard(h, {
				isRecommended: false,
				preview: previewPane(h, [miniBuilder(h)]),
				title: "Set it up in the dashboard",
				description:
					"Name the page, pick components from your monitors or add URLs to check, choose a theme and a domain. A live preview updates as you type.",
				chips: [chip(h, "About 5 minutes"), chip(h, "No code")],
				action: LinkButton(
					h,
					{ href: newStatusPageHref("manual"), variant: "outline", className: "mt-auto w-full" },
					["Open the builder"],
				),
			}),
		),
		HStack(h, { gap: "6", wrap: true, className: "gap-y-3 border-t pt-5 font-mono text-xs" }).children(
			Typography(h, { tone: "muted" }).children("Both paths end with"),
			Arr.map(OUTCOMES, (outcome) =>
				HStack(h, { gap: "2" })
					.key(outcome)
					.children(
						StatusDot(h, { tone: "ok" }),
						Typography(h, { tone: "foreground" }).children(outcome),
					),
			),
		),
	)
