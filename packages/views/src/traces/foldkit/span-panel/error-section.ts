import { JSON_TOKEN_COLOR, parseErrorBody, splitErrorText, tokenizeJson } from "@maple/ui/lib/error-body"
import { formatErrorPrompt } from "@maple/ui/lib/error-prompt"
import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { eyebrow } from "@maple/views/ui/eyebrow"
import { icon } from "@maple/views/ui/icon"
import { pressable } from "@maple/views/ui/pressable"
import { textLink } from "@maple/views/ui/text-link"
import { copyButton, statusOf } from "./copy"
import { Message } from "./message"
import type { PanelState as Model } from "../../span-panel/model"
import { hstack } from "@maple/views/ui/stack"
import { Array as Arr, String as Str } from "effect"
import { typography } from "../../../ui/typography"

// The span's error section, with a "Copy as prompt" payload.

type H = HtmlBuilder<Message>

const COLLAPSED_LINES = 3
const LINE_HEIGHT = 1.625

export type ErrorSectionInput = Readonly<{
	message: string
	prompt: Readonly<{ serviceName: string; operation: string; attributes: Readonly<Record<string, string>> }>
	/** A short tag beside the title (the agent popover's `error.type`). */
	badge?: string | undefined
	className?: string | undefined
}>

const BODY_ID = "error-body"

export const errorSection = (h: H, model: Model, input: ErrorSectionInput): Html => {
	const { message } = input
	const body = parseErrorBody(message)
	const isLong = Str.split("\n")(body.full).length > COLLAPSED_LINES || message.length > 160
	const isClamped = isLong && !model.isErrorExpanded
	const status = statusOf(model, BODY_ID)
	return h.div(
		[
			h.Class(
				cn(
					"mx-3 my-2 rounded-md border border-severity-error-a3 bg-severity-error-a1 p-3",
					input.className,
				),
			),
		],
		[
			hstack(h, { gap: "2", shrink: true }, [
				icon(h, "CircleWarningIcon", { size: 14, className: "shrink-0 text-severity-error" }),
				eyebrow(h, { variant: "label", tone: "error", className: "shrink-0" }, ["Error"]),
				...(input.badge === undefined || input.badge === ""
					? []
					: [
							typography(
								h,
								{
									size: "2xs",
									tone: "soft",
									mono: true,
									truncate: true,
									className: "min-w-0",
									attributes: [h.Title(input.badge)],
								},
								[input.badge],
							),
						]),
				...(body.format === "json"
					? [
							hstack(
								h,
								{
									gap: "1",
									align: "center",
									as: "span",
									className:
										"shrink-0 rounded-sm border border-severity-error-a3 px-1 py-px font-mono text-4xs text-severity-error uppercase",
									attributes: [h.Title("JSON payload")],
								},
								[icon(h, "BracketsCurlyIcon", { size: 9 }), "json"],
							),
						]
					: []),
				copyButton(h, model, {
					id: "error-prompt",
					value: formatErrorPrompt({
						message,
						serviceName: input.prompt.serviceName,
						operation: input.prompt.operation,
						attributes: { ...input.prompt.attributes },
					}),
					label: "error as an AI prompt",
					idleIcon: "SparkleIcon",
					iconSize: 12,
					tooltipId: "span-panel-error-prompt",
					className:
						"ml-auto size-5 shrink-0 rounded-sm text-muted-foreground hover:bg-severity-error-a2 active:bg-severity-error-a2 hover:text-severity-error active:text-severity-error sm:size-5",
				}),
			]),
			pressable(
				h,
				{
					label: "Copy error message",
					onClick: Message.ClickedCopy({ id: BODY_ID, text: body.full }),
					className: cn(
						"mt-1.5 block w-full cursor-copy rounded-sm text-left font-mono text-2xs text-foreground-soft leading-relaxed",
						"duration-150 hover:text-foreground active:text-foreground motion-reduce:transition-none",
						"data-[copy-status=copied]:text-severity-info",
					),
					attributes: [h.DataAttribute("copy-status", status), h.Title("Click to copy")],
				},
				[
					h.pre(
						[
							h.Class(
								cn(
									"whitespace-pre-wrap break-words",
									isClamped &&
										"overflow-hidden [mask-image:linear-gradient(to_bottom,black_calc(100%-1.25em),transparent)]",
								),
							),
							...(isClamped
								? [h.Style({ "max-height": `${COLLAPSED_LINES * LINE_HEIGHT}em` })]
								: []),
						],
						body.format === "json"
							? Arr.map(tokenizeJson(body.full), (token) =>
									h.span([h.Style({ color: JSON_TOKEN_COLOR[token.type] })], [token.text]),
								)
							: Arr.map(splitErrorText(body.full), (line) =>
									h.span(
										[h.Class(cn("block", line.frame && "text-foreground-subtle"))],
										[line.text === "" ? " " : line.text],
									),
								),
					),
				],
			),
			...(isLong
				? [
						textLink(
							h,
							{
								tone: "muted",
								onClick: Message.ToggledErrorExpanded(),
								size: "2xs",
								className: "mt-1 rounded-sm",
								attributes: [h.AriaExpanded(model.isErrorExpanded)],
							},
							[model.isErrorExpanded ? "Show less" : "Show more"],
						),
					]
				: []),
		],
	)
}
