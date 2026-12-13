// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Number as Num, Schema, Array as Arr, Option } from "effect"
import { formatBytes, formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import {
	type PayloadLine,
	parsePayload,
	payloadLines,
	payloadLinesBytes,
	unwrapToolErrorText,
	whatsWrong,
} from "../../../kit/tools/tool-error-display"
import { type ModalState as Model, type ToolErrorOccurrenceRow } from "./modal-data"
import { ToolMessage as Message } from "./messages"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"

const encodePrettyJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

type H = Html.H<Message>

const payloadHead = (
	h: H,
	options: Readonly<{ label: string; attribute: string; bytes: number; action?: View.Content<Message> }>,
) =>
	HStack(h, { gap: "2", align: "center", className: "font-mono leading-3.5" }).children(
		Eyebrow(h, { variant: "mono" }, [options.label]),
		Typography(h, { size: "2xs", tone: "faint", truncate: true }).children(
			options.attribute,
			options.bytes > 0 ? [` · ${formatBytes(options.bytes)}`] : [],
		),
		h.span.class("grow"),
		options.action === undefined ? [] : [options.action],
	)

const notRecorded = (h: H, what: "arguments" | "result") =>
	VStack(h, {
		gap: "1",
		className: "rounded-md border border-dashed border-input p-3.5 font-mono",
	}).children(
		Typography(h, { size: "xs", tone: "muted" }).children("Not recorded"),
		Typography(h, { size: "2xs", tone: "subtle", className: "leading-3.75" }).children(
			"The span has no ",
			what,
			" attribute.",
		),
	)

const payloadLineView = (h: H, line: PayloadLine) =>
	h.div
		.class(cn("pr-3.5", line.highlight && "border-l-2 border-l-severity-error bg-severity-error-a2"))
		.attr(
			"style",
			styleText({
				"padding-left": `${Num.subtract(Num.sum(14, Num.multiply(line.depth, 16)), line.highlight ? 2 : 0)}px`,
			}),
		)
		.children(
			line.missingKey !== undefined
				? HStack(h, {
						gap: "2",
						align: "center",
						inline: true,
						as: "span",
						className:
							"my-0.5 rounded-xs border border-dashed border-severity-error-a4 px-1.5 text-2xs leading-4 text-severity-error",
					}).children(
						'"',
						line.missingKey,
						'"',
						h.span.class("opacity-80").children("missing, required"),
					)
				: h.span
						.class(
							cn(
								"whitespace-pre-wrap break-words",
								line.highlight
									? "text-foreground"
									: line.folded !== undefined
										? "text-muted-foreground"
										: "text-foreground-soft",
							),
						)
						.children(line.text),
			line.folded === undefined
				? []
				: [Badge(h, { variant: "muted", size: "xs", className: "ml-2" }).children(line.folded)],
			line.note === undefined
				? []
				: [
						HStack(h, {
							gap: "2.5",
							align: "center",
							className: "pb-1 text-2xs leading-3.5",
						}).children(
							Typography(h, { tone: "error" }).children("↑ ", line.note.text),
							line.note.hiddenBytes > 0
								? [
										Badge(h, { variant: "muted", size: "xs" }).children(
											"+",
											formatBytes(line.note.hiddenBytes),
											" not shown",
										),
									]
								: [],
						),
					],
		)

const utf8Length = (text: string) => new TextEncoder().encode(text).length

/** The arguments shortened around the error path; "Show full payload" is everything the read carries. */
const argumentsBlock = (h: H, model: Model, row: ToolErrorOccurrenceRow, message: string, args: unknown) => {
	if (row.arguments === "")
		return VStack(h, { gap: "2", shrink: true, className: "w-0 grow max-lg:w-full" }).children(
			payloadHead(h, { label: "Arguments", attribute: "gen_ai.tool.call.arguments", bytes: 0 }),
			notRecorded(h, "arguments"),
		)
	const lines = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(args), (args) => payloadLines(args, message)),
	)
	const isFull = model.isFullArguments
	const isTruncatedByRead = row.argumentsBytes > utf8Length(row.arguments)
	const copyLabel =
		model.argumentsCopy === "failed"
			? "Copy failed"
			: model.argumentsCopy === "copied"
				? "Copied"
				: "Copy"
	const note = isTruncatedByRead
		? `The first ${formatNumber(row.arguments.length)} characters of ${formatBytes(row.argumentsBytes)}`
		: lines !== undefined && !isFull
			? `Showing ${formatBytes(Num.ReducerMin.combine(payloadLinesBytes(lines), row.argumentsBytes))} of ${formatBytes(row.argumentsBytes)} · long strings shortened around the error path`
			: undefined
	return VStack(h, { gap: "2", shrink: true, className: "w-0 grow max-lg:w-full" }).children(
		payloadHead(h, {
			label: "Arguments",
			attribute: "gen_ai.tool.call.arguments",
			bytes: row.argumentsBytes,
			action: Button(h, { mono: true, variant: "ghost-muted", size: "2xs" }, [copyLabel]).on(
				"click",
				Message.ClickedCopyArguments({ text: row.arguments }),
			),
		}),
		lines === undefined || isFull
			? h.pre
					.class(
						"max-h-[480px] overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-sidebar p-3 font-mono text-xs leading-4.5 text-foreground-soft",
					)
					.children(args === undefined ? row.arguments : encodePrettyJson(args))
			: VStack(h, {
					className:
						"overflow-x-auto rounded-md border border-border bg-sidebar py-3 font-mono text-xs leading-4.5",
				}).children(Arr.map(lines, (line) => payloadLineView(h, line))),
		HStack(h, {
			gap: "2.5",
			align: "center",
			className: "font-mono text-2xs leading-3.5 text-foreground-subtle",
		}).children(
			h.span(note === undefined ? [] : [note]),
			h.span.class("grow"),
			lines === undefined
				? []
				: [
						Button(h, { variant: "outline", size: "2xs" }, [
							isFull ? "Shorten" : "Show full payload",
						]).on("click", Message.ToggledFullArguments()),
					],
		),
	)
}

const resultBlock = (h: H, row: ToolErrorOccurrenceRow) => {
	const parsed = parsePayload(row.result)
	const source = unwrapToolErrorText(row.result).source
	return VStack(h, { gap: "2", className: "w-[320px] shrink-0 max-lg:w-full" }).children(
		payloadHead(h, { label: "Result", attribute: "gen_ai.tool.call.result", bytes: row.resultBytes }),
		row.result === ""
			? notRecorded(h, "result")
			: h.pre
					.class(
						"max-h-[480px] overflow-auto whitespace-pre-wrap break-words rounded-md border border-severity-error-a3 bg-sidebar p-3 font-mono text-xs leading-4.5 text-foreground-soft",
					)
					.children(parsed === undefined ? row.result : encodePrettyJson(parsed)),
		source === undefined
			? []
			: [
					Typography(h, {
						size: "2xs",
						tone: "subtle",
						mono: true,
						className: "leading-3.5",
					}).children("Error message read from ", source),
				],
	)
}

/** The open sample: the "What's wrong" hint, an empty call's explanation, then both payloads. */
export const sampleBody = (h: H, model: Model, row: ToolErrorOccurrenceRow) => {
	const message = unwrapToolErrorText(row.message).text
	const args = parsePayload(row.arguments)
	const hint = whatsWrong(message, args)
	return VStack(h, { className: "gap-3.5 pr-6 pb-5 pl-12.5" }).children(
		hint === undefined
			? []
			: [
					HStack(h, {
						gap: "3",
						align: "baseline",
						className:
							"rounded-md border border-severity-error-a3 bg-severity-error/[0.07] px-3 py-2 font-mono",
					}).children(
						Eyebrow(h, { variant: "label", tone: "error", className: "shrink-0", leading: "4" }, [
							"What's wrong",
						]),
						Typography(h, { size: "xs", tone: "soft", className: "leading-4" }).children(
							Typography(h, { tone: "foreground", weight: "medium" }).children(hint.subject),
							" ",
							hint.text,
						),
					),
				],
		row.arguments === "" && row.result === ""
			? [
					HStack(h, {
						gap: "3",
						align: "start",
						className: "rounded-md border border-border bg-sidebar p-3 font-mono",
					}).children(
						StatusDot(h, {
							tone: "custom",
							className: "mt-[calc(--spacing(1)+1px)] bg-muted-foreground",
						}),
						VStack(h, { gap: "1", as: "span" }).children(
							Typography(h, {
								size: "xs",
								tone: "foreground",
								className: "leading-4",
							}).children("The tool reported no error detail"),
							Typography(h, { size: "xs", tone: "muted", className: "leading-4.25" }).children(
								"This call recorded no arguments and no result, so the cause of the failure isn't in the telemetry. The message above is all the span carries.",
							),
						),
					),
				]
			: [],
		h.div
			.class("flex items-start gap-4 max-lg:flex-col")
			.children(argumentsBlock(h, model, row, message, args), resultBlock(h, row)),
	)
}
