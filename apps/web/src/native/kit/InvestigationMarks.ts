// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { V2Investigation } from "@maple/domain/http/v2"
import type { Html } from "@effect/ui/html"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { TONE_FILL, TONE_TEXT, type Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { investigationKindKey, type InvestigationKindKey } from "@maple/web-data/investigations/display"
import { BareInput } from "@maple/views/kit/BareInput"
import { Button } from "@maple/views/kit/Button"
import { Card } from "@maple/views/kit/Card"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import type { IconName } from "@maple/views/ui/icon.helpers"
import { hstackClass } from "@maple/views/ui/stack.helpers"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, String as Str } from "effect"
import { INVESTIGATION_STATUS, type InvestigationStatus } from "../../page/kit/investigation-status"

// An investigation's marks (Effect UI): its state badge, kind, confidence and the investigate bar,
// as the Foldkit investigations kit drew them.

type Confidence = NonNullable<V2Investigation["confidence"]>

/** An investigation's state as a badge, in the shared word and tone. */
export const InvestigationStatusBadge = <M>(h: Html.H<M>, status: InvestigationStatus, className?: string) =>
	Badge(h, { variant: INVESTIGATION_STATUS[status].tone, className }).children(
		INVESTIGATION_STATUS[status].label,
	)

export const ORIGIN = { user: "Manual", system: "Automatic" } as const satisfies Record<
	V2Investigation["seeded_by"],
	string
>

export const KIND_LABEL = {
	alert: "Alert",
	anomaly: "Anomaly",
	error: "Error",
	question: "Question",
	verification: "Fix check",
} as const satisfies Record<InvestigationKindKey, string>

const KIND_ICON = {
	alert: "BellIcon",
	anomaly: "PulseIcon",
	error: "CircleWarningIcon",
	question: "CircleQuestionIcon",
	verification: "MagnifierCheckIcon",
} as const satisfies Record<InvestigationKindKey, IconName>

export const investigationKindLabel = (subject: V2Investigation["subject"]): string =>
	KIND_LABEL[investigationKindKey(subject)]

/** Kind, and the user glyph when a person started it. */
export const KindMarker = <M>(
	h: Html.H<M>,
	subject: V2Investigation["subject"],
	seededBy: V2Investigation["seeded_by"],
	className?: string,
) => {
	const kind = investigationKindKey(subject)
	const label = `${KIND_LABEL[kind]} · started ${seededBy === "user" ? "manually" : "automatically"}`
	return h.span
		.attrs({
			class: cn("flex shrink-0 items-center gap-1 text-muted-foreground", className),
			title: label,
		})
		.children(
			h.span.class("sr-only").children(label),
			Icon(h, KIND_ICON[kind], { className: "size-3.5" }),
			seededBy === "user" && Icon(h, "UserIcon", { className: "size-3" }),
		)
}

const CONFIDENCE_TONE_OF = { high: "ok", medium: "warn", low: "neutral" } as const satisfies Record<
	Confidence,
	Tone
>

export const CONFIDENCE_TONE = {
	high: TONE_TEXT.info,
	medium: TONE_TEXT[CONFIDENCE_TONE_OF.medium],
	low: TONE_TEXT[CONFIDENCE_TONE_OF.low],
} as const satisfies Record<Confidence, string>

const FILLED = { high: 3, medium: 2, low: 1 } as const satisfies Record<Confidence, number>
const BAR_HEIGHT = ["h-1.5", "h-2", "h-2.5"] as const

/** Three bars and the word; a dash before a diagnosis. */
export const ConfidenceMeter = <M>(h: Html.H<M>, confidence: Confidence | null, className?: string) => {
	if (confidence === null)
		return h.span
			.attrs({
				class: cn(typographyClass({ size: "xs", tone: "subtle" }), className),
				title: "No diagnosis yet",
			})
			.children(EMPTY_VALUE)
	const filled = FILLED[confidence]
	return h.span
		.attrs({
			class: cn(hstackClass({ gap: "1.5", inline: true }), className),
			title: `Diagnosis confidence: ${confidence}`,
		})
		.children(
			HStack(h, { align: "end", as: "span", className: "gap-px" })
				.attr("aria-hidden", "true")
				.children(
					Arr.map(BAR_HEIGHT, (height, index) =>
						h.span
							.key(height)
							.class(
								cn(
									"w-[3px] rounded-2xs",
									height,
									index < filled ? TONE_FILL[CONFIDENCE_TONE_OF[confidence]] : "bg-border",
								),
							),
					),
				),
			h.span.class(cn("text-xs capitalize", CONFIDENCE_TONE[confidence])).children(confidence),
		)
}

export type InvestigateBarOptions<M> = Readonly<{
	value: string
	onInput: (value: string) => M
	onSubmit: M
	isBusy: boolean
	isAccent?: boolean | undefined
	placeholder?: string | undefined
}>

/** One field, one verb; `accent` on the first-run hero. */
export const InvestigateBar = <M>(h: Html.H<M>, options: InvestigateBarOptions<M>) =>
	h.form
		.class(
			cn(
				"flex h-10 items-center gap-3 rounded-lg border bg-card px-3.5 focus-within:border-ring",
				options.isAccent === true ? "border-primary-a4" : "border-input",
			),
		)
		.on("submit", options.onSubmit, { preventDefault: true })
		.children(
			Icon(h, "ChatBubbleSparkleIcon", { size: 14, className: "shrink-0 text-primary" }),
			BareInput(h, {
				className: "flex-1 font-prose text-sm text-foreground placeholder:text-muted-foreground",
			})
				.attrs({
					placeholder:
						options.placeholder ?? "Ask Maple to investigate a service, a symptom or a question",
					"aria-label": "What should Maple investigate?",
				})
				.value(options.value)
				.on("input", ({ value }) => options.onInput(value)),
			Button(
				h,
				{
					type: "submit",
					size: "sm",
					// Primary once there is something to send, so an actionable button never reads as disabled.
					variant:
						options.isAccent === true || Str.trim(options.value) !== "" ? "default" : "secondary",
					className: "h-6.5 shrink-0 px-3 text-xs",
					isLoading: options.isBusy,
					isDisabled: Str.trim(options.value) === "",
				},
				["Investigate"],
			),
		)

/** The AI diagnosis card's surface: a card on the primary hairline, leading a thread. */
export const ReportCardShell = <M>(h: Html.H<M>) => Card(h, "gap-4 border-primary-a3 bg-card p-5")
