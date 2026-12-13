// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The setup without the script, as `view-gcp-setup-methods`: exact names to copy, a removal row, and
 * the console steps as one list with one step open at a time.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Pressable } from "@maple/views/kit/Pressable"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import type { GcpManualStep, GcpStepField } from "../../infra-integrations/model/gcp/setup-steps"
import { ExternalLink, SMALL } from "./gcp-parts"
import { type GcpConfigure, GcpCardMessage as Msg } from "./gcp-model"

type H = Html.H<Msg>

/** An exact name in mono with its copy button, or a setting in words. */
/** `key` tells its copy button apart from another of the same value. */
export const GcpValue = (h: H, key: string, value: GcpStepField["value"], copy = true): View.Content<Msg> => {
	if (typeof value !== "string")
		return HStack(h, { align: "stretch", wrap: true, as: "span", className: "gap-x-2 gap-y-1" }).children(
			...Arr.map(value, (one, index) => GcpValue(h, `${key}-${index}`, one, copy)),
		)
	if (!copy) return Typography(h, { tone: "foreground" }).children(value)
	return HStack(h, {
		gap: "0.5",
		align: "start",
		inline: true,
		as: "span",
		className: "max-w-full",
	}).children(
		InlineCode(h, { size: "xs", className: "min-w-0 break-all" }).children(value),
		CopyButton(h, {
			key: `value-${key}`,
			props: { value, label: "value", iconSize: 12, className: "size-6 shrink-0" },
		}),
	)
}

/** A removal row: what, its name to copy, and where in the console. */
export const RemovalItem = (h: H, item: Readonly<{ what: string; name: string; consoleUrl: string }>) =>
	h.li
		.key(item.what)
		.children(
			Typography(h, { tone: "muted" }).children(item.what),
			" ",
			GcpValue(h, `removal-${item.what}`, item.name),
			" ",
			ExternalLink(h, item.consoleUrl, "Open in console"),
		)

const StepBody = (h: H, step: GcpManualStep) =>
	VStack(h, { gap: "3", className: "pr-4 pb-4 pl-12" }).children(
		h.p.class(SMALL).children(
			step.intro,
			" ",
			TextLink(h, { weight: "medium", href: step.consoleUrl, tone: "foreground" })
				.attrs({ target: "_blank", rel: "noreferrer" })
				.children("Open in console", Icon(h, "ExternalLinkIcon", { size: 12 })),
		),
		h.dl
			.class(
				"grid grid-cols-1 items-baseline gap-x-4 gap-y-1 text-xs/5 sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)] sm:gap-y-2",
			)
			.children(
				...Arr.map(step.fields, (field) =>
					h.div
						.key(field.label)
						.class("contents")
						.children(
							h.dt.class("text-muted-foreground").children(field.label),
							h.dd
								.class("min-w-0")
								.children(
									GcpValue(h, `${step.title}-${field.label}`, field.value, field.copy),
								),
						),
				),
			),
		step.notes.length > 0 &&
			VStack(h, {
				gap: "1",
				as: "ul",
				className: "list-disc pl-4 text-xs/5 text-pretty text-muted-foreground",
			}).children(...Arr.map(step.notes, (note) => h.li.key(note).children(note))),
	)

/** The console steps as one list, one open at a time; untouched, the first is open. */
export const ManualSteps = (
	h: H,
	configure: GcpConfigure,
	options: Readonly<{
		heading: string
		detail: string
		steps: ReadonlyArray<GcpManualStep>
		docsHref: string
	}>,
) => {
	const firstTitle = options.steps[0]?.title ?? null
	const open = configure.isManualTouched ? configure.manualOpen : firstTitle
	return VStack(h, { gap: "3", as: "section" }).children(
		HStack(h, {
			align: "baseline",
			justify: "between",
			wrap: true,
			className: "gap-x-4 gap-y-1",
		}).children(
			VStack(h, { gap: "0.5" }).children(
				Heading(h, { level: 3, variant: "subsection" }).children(options.heading),
				h.p.class(SMALL).children(options.detail),
			),
			h.span.class("text-xs/5").children(ExternalLink(h, options.docsHref, "Full guide in the docs")),
		),
		DividedList(h, { as: "ol" }).children(
			...Arr.map(options.steps, (step, index) => {
				const expanded = open === step.title
				return h.li.key(step.title).children(
					HStack(h, { gap: "3", className: "px-4 py-3" }).children(
						HStack(h, {
							align: "center",
							justify: "center",
							as: "span",
							className:
								"size-5 shrink-0 rounded-full border text-2xs font-medium text-muted-foreground",
						})
							.attr("aria-hidden", "true")
							.children(String(Num.increment(index))),
						Pressable(h, {
							className:
								"flex min-w-0 flex-1 items-center gap-3 text-left text-sm font-medium outline-none focus-visible:underline focus-visible:ring-0",
						})
							.attr("aria-expanded", expanded ? "true" : "false")
							.on("click", Msg.ClickedManualStep({ title: step.title, firstTitle }))
							.children(
								h.span.class("min-w-0 flex-1").children(step.title),
								!expanded &&
									h.span
										.class(
											"max-w-1/2 min-w-0 truncate font-mono text-xs font-normal text-muted-foreground",
										)
										.children(step.summary),
								Icon(h, "ChevronDownIcon", {
									size: 14,
									className: cn(
										typographyClass({
											tone: "muted",
											className: "shrink-0 transition-transform",
										}),
										expanded && "rotate-180",
									),
								}),
							),
					),
					expanded && StepBody(h, step),
				)
			}),
		),
	)
}
