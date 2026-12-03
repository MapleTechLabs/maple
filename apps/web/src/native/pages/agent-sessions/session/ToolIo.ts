// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** A tool call's two halves, Sent and Returned, each a clamped payload with its copy and json/raw switch. */
import type { Html } from "@effect/ui/html"
import type { TranscriptPayload } from "@maple/agent-sessions"
import { formatBytes } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr } from "effect"
import {
	type BodyHost,
	ClampedBody,
	type ClampLines,
	disclosed,
	jsonPayload,
	PayloadCopyButton,
	ViewSwitch,
} from "./Bodies"
import type { SessionMessage as Msg } from "./messages"

type H = Html.H<Msg>

const IN_CLAMP: ClampLines = 8
const OUT_CLAMP: ClampLines = 14
const META = typographyClass({ size: "3xs", tone: "muted", mono: true })
const GUTTER = "flex w-8 shrink-0 flex-col items-center gap-1.5 pt-2.5"

const sizeLine = (payload: TranscriptPayload): string => {
	const size = formatBytes(payload.byteLength)
	return payload.lineCount > 1 ? `${size} · ${payload.lineCount} lines` : size
}

/** The collapsed card's stand-in: both sizes, in gutter order. */
export const ToolIoSummary = (
	h: H,
	args: TranscriptPayload | undefined,
	result: TranscriptPayload | undefined,
) =>
	HStack(h, {
		gap: "1",
		align: "center",
		as: "span",
		className: "shrink-0 font-mono text-2xs text-muted-foreground",
	}).children(
		Icon(h, "ArrowDownIcon", { size: 10, className: "text-foreground-subtle" }),
		args === undefined ? "not captured" : formatBytes(args.byteLength),
		Icon(h, "ArrowUpIcon", { size: 10, className: "ml-2 text-chart-4" }),
		result === undefined ? "not captured" : sizeLine(result),
	)

const Marker = (h: H, direction: "in" | "out", isFailed: boolean) =>
	direction === "in"
		? HStack(h, {
				align: "center",
				justify: "center",
				as: "span",
				className: "size-4 shrink-0 rounded-full border border-input",
			}).children(Icon(h, "ArrowDownIcon", { size: 9, className: "text-muted-foreground" }))
		: h.span
				.class(
					cn(
						"flex size-4 shrink-0 items-center justify-center rounded-full",
						isFailed ? "bg-severity-error" : "bg-chart-4",
					),
				)
				.children(Icon(h, "ArrowUpIcon", { size: 9, className: "text-background" }))

export const TruncatedNote = (h: H) =>
	Typography(h, { size: "2xs", tone: "muted", as: "p", className: "italic" }).children(
		"Cut off here by the instrumentation, not by Maple. The tail was never recorded.",
	)

export const TruncatedBadge = (h: H) =>
	Badge(h, { size: "xs", mono: true, variant: "warn" }).children("truncated by the emitter")

/** The copy and the rendered/raw switch at a payload header's right edge. */
export const PayloadActions = (
	h: H,
	host: BodyHost,
	options: Readonly<{ payload: TranscriptPayload; textKey: string; label: string }>,
) => {
	if (options.payload.text === "") return []
	const { formatted, isJson } = jsonPayload(options.payload.text)
	const rawKey = `${options.textKey}:raw`
	const isRaw = disclosed(host.openRows, rawKey, false)
	return [
		HStack(h, { align: "center", as: "span", className: "-my-1 ml-auto" }).children(
			isJson && ViewSwitch(h, { rendered: "json", isRaw, rawKey, className: "mr-1" }),
			PayloadCopyButton(h, host, {
				key: options.textKey,
				value: isRaw ? options.payload.text : formatted,
				label: options.label,
			}),
		),
	]
}

/** The payload's body, pretty-printed unless the reader chose raw. */
export const PayloadBody = (
	h: H,
	host: BodyHost,
	options: Readonly<{
		payload: TranscriptPayload
		textKey: string
		clampLines: ClampLines
		toneClass?: string | undefined
	}>,
) => {
	if (options.payload.text === "") return []
	const { formatted, isJson } = jsonPayload(options.payload.text)
	const isRaw = disclosed(host.openRows, `${options.textKey}:raw`, false)
	return [
		ClampedBody(h, host, {
			text: isRaw ? options.payload.text : formatted,
			textKey: options.textKey,
			rendering: !isRaw && isJson ? "json" : "text",
			isMono: true,
			clampLines: options.clampLines,
			toneClass: options.toneClass,
		}),
	]
}

type Half = Readonly<{
	direction: "in" | "out"
	label: string
	name: string
	payload: TranscriptPayload
	meta?: string | undefined
	isFailed: boolean
	clampLines: ClampLines
	textKey: string
}>

const IoHalf = (h: H, host: BodyHost, half: Half) =>
	h.div
		.class(
			cn(
				"flex items-stretch",
				half.direction === "in" ? "bg-surface-sunken" : "border-border-subtle border-t",
				half.direction === "out" && half.isFailed && "bg-severity-error-a1",
			),
		)
		.children(
			h.div
				.class(GUTTER)
				.children(
					Marker(h, half.direction, half.isFailed),
					half.direction === "in" &&
						h.span.attrs({ "aria-hidden": "true", class: "w-px grow bg-input" }),
				),
			VStack(h, { gap: "2", shrink: true, className: "grow pt-2.5 pr-3 pb-3" }).children(
				HStack(h, { gap: "2", wrap: true }).children(
					Eyebrow(h, { variant: "mono", tone: half.isFailed ? "error" : "foreground" }, [
						half.label,
					]),
					h.span.class(META).children(
						Arr.join(
							Arr.filter(
								[half.name, half.meta, sizeLine(half.payload)],
								(part): part is string => part !== undefined && part !== "",
							),
							" · ",
						),
					),
					half.payload.truncatedByEmitter && TruncatedBadge(h),
					...PayloadActions(h, host, {
						payload: half.payload,
						textKey: half.textKey,
						label: half.name,
					}),
				),
				...PayloadBody(h, host, {
					payload: half.payload,
					textKey: half.textKey,
					clampLines: half.clampLines,
					toneClass: half.isFailed ? "text-severity-error" : undefined,
				}),
				half.payload.truncatedByEmitter && TruncatedNote(h),
			),
		)

const MissingHalf = (h: H, label: string, note: string) =>
	HStack(h, {
		align: "center",
		className: "border-input border-t border-dashed bg-surface-faint py-2.5 pr-3",
	}).children(
		HStack(h, { align: "stretch", justify: "center", as: "span", className: "w-8 shrink-0" }).children(
			HStack(h, {
				align: "center",
				justify: "center",
				as: "span",
				className: "size-4 rounded-full border border-input border-dashed",
			}).children(Icon(h, "CircleQuestionIcon", { size: 9, className: "text-muted-foreground" })),
		),
		Eyebrow(h, { variant: "mono", tone: "muted", className: "shrink-0 pr-2.5" }, [label]),
		Typography(h, { size: "xs", tone: "muted", className: "min-w-0" }).children(note),
	)

/** Both halves always drawn; one quiet line when neither was captured. */
export const ToolIo = (
	h: H,
	host: BodyHost,
	options: Readonly<{
		args: TranscriptPayload | undefined
		result: TranscriptPayload | undefined
		isFailed: boolean
		resultMeta?: string | undefined
		missingResultNote: string
		keyPrefix: string
	}>,
) => {
	const { args, result } = options
	if (args === undefined && result === undefined)
		return [
			HStack(h, {
				gap: "2.5",
				align: "center",
				className: "border-input border-t border-dashed bg-surface-faint px-3 py-2.5",
			}).children(
				HStack(h, {
					gap: "0.5",
					align: "center",
					as: "span",
					className: "shrink-0 text-foreground-subtle",
				})
					.attr("aria-hidden", "true")
					.children(Icon(h, "ArrowDownIcon", { size: 10 }), Icon(h, "ArrowUpIcon", { size: 10 })),
				Typography(h, { size: "xs", tone: "muted", className: "min-w-0" }).children(
					"Payloads not captured. This span records the call's timing and identity only.",
				),
			),
		]
	return [
		args === undefined
			? MissingHalf(h, "Sent", "not captured. The span carries no arguments attribute.")
			: IoHalf(h, host, {
					direction: "in",
					label: "Sent",
					name: "arguments",
					payload: args,
					isFailed: false,
					clampLines: IN_CLAMP,
					textKey: `${options.keyPrefix}:args-text`,
				}),
		result === undefined
			? MissingHalf(h, "Returned", options.missingResultNote)
			: IoHalf(h, host, {
					direction: "out",
					label: options.isFailed ? "Returned · error" : "Returned",
					name: "result",
					payload: result,
					meta: options.resultMeta,
					isFailed: options.isFailed,
					clampLines: OUT_CLAMP,
					textKey: `${options.keyPrefix}:result-text`,
				}),
	]
}
