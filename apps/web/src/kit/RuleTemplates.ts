// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { CardButton } from "@maple/views/kit/CardButton"
import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogPortal,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import { Icon } from "@maple/views/kit/Icon"
import type { IconName } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { HStack } from "@maple/views/kit/Stack"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr } from "effect"
import { ALERT_TEMPLATES } from "../pages/alerts/model/shared/templates"
import { AppRoute, hrefOf } from "../route"

// The rule templates picker (Effect UI), as `page/alerts/editor/view-templates`: a tile per
// template, "Start blank", and how to alert on a dashboard chart. The opener holds `open`.

export const RULE_TEMPLATES_ID = "alert-rule-templates"

const TILE_LAYOUT = "flex h-full flex-col gap-3 p-4"

const TileHead = <M>(h: Html.H<M>, iconName: IconName, title: string, subtitle: string) =>
	h.div.class("space-y-1").children(
		HStack(h, { gap: "2" }).children(
			HStack(h, {
				align: "center",
				justify: "center",
				as: "span",
				className: "size-7 rounded-md bg-primary-a2 text-primary",
			}).children(Icon(h, iconName, { size: 18 })),
			h.span.class("font-prose font-medium text-sm").children(title),
		),
		h.p.class("font-prose text-muted-foreground text-xs leading-snug").children(subtitle),
	)

const Chevron = <M>(h: Html.H<M>) =>
	Icon(h, "ChevronRightIcon", {
		size: 14,
		className: "shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5",
	})

const Foot = <M>(h: Html.H<M>) =>
	HStack(h, { gap: "2", align: "center", justify: "between", shrink: true, className: "mt-auto" })

export type RuleTemplatesOptions<M> = Readonly<{
	open: boolean
	/** Escape, the backdrop, Cancel. */
	onClose: M
	onPick: (templateId: string) => M
	onStartBlank: M
}>

const Tiles = <M>(h: Html.H<M>, options: RuleTemplatesOptions<M>) => [
	...Arr.map(ALERT_TEMPLATES, (template) =>
		CardButton(h, { className: TILE_LAYOUT })
			.on("click", options.onPick(template.id))
			.children(
				TileHead(h, template.icon, template.title, template.description),
				Foot(h).children(
					InlineCode(h, {
						size: "2xs",
						tone: "muted",
						className: "min-w-0 truncate whitespace-nowrap",
					}).children(template.summary),
					Chevron(h),
				),
			),
	),
	CardButton(h, { className: TILE_LAYOUT })
		.on("click", options.onStartBlank)
		.children(
			TileHead(h, "SquarePlusIcon", "Start blank", "Build a rule from scratch."),
			Foot(h).children(
				// One line, so the chevron sits on the same row as the siblings' chips.
				h.p
					.class("min-w-0 truncate font-prose text-muted-foreground text-xs")
					.children("Choose a signal"),
				Chevron(h),
			),
		),
	// Instructions, not a choice: a note under the tiles rather than another card.
	h.p.class("mt-1 flex items-center gap-2 font-prose text-muted-foreground text-xs md:col-span-3").children(
		Icon(h, "ChartBarIcon", { size: 14, className: "shrink-0" }),
		h.span.children(
			"To alert on a dashboard chart, open it in ",
			h.a
				.attrs({
					href: hrefOf(AppRoute.Dashboards({ search: {} })),
					class: typographyClass({ tone: "foreground", className: "underline underline-offset-2" }),
				})
				.children("Dashboards"),
			" and choose “Create alert” from the chart's menu.",
		),
	),
]

/** "Start with a template": every template as a tile, then Start blank. */
export const RuleTemplates = <M>(h: Html.H<M>, options: RuleTemplatesOptions<M>) =>
	Dialog(h, {
		key: RULE_TEMPLATES_ID,
		props: { id: RULE_TEMPLATES_ID, kind: "dialog", open: options.open, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? options.onClose : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, { className: "w-[860px] max-w-[92vw]", hasDescription: true })?.children(
				DialogHeader(h, "dialog").children(
					DialogTitle(h, "dialog", RULE_TEMPLATES_ID).children("Start with a template"),
					DialogDescription(h, "dialog", RULE_TEMPLATES_ID).children(
						"These cover the most common alerts. Every field stays editable after you pick one.",
					),
				),
				h.div.class("grid gap-3 px-6 pb-6 md:grid-cols-3").children(Tiles(h, options)),
				DialogFooter(h, "dialog").children(
					dialog.close(Button(h, { variant: "outline" }, ["Cancel"])),
				),
			) ?? h.text(""),
	})
