// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { Number as Num, Array as Arr } from "effect"
import {
	commandEnding,
	type EffectUiSpan,
	sourceMark,
	sourceTitle,
	type StoryStep,
} from "../../traces/effect-ui"
import { formatEventOffset } from "../../traces/span-events"
import type { IconName } from "../icon.helpers"
import type { TypographyTone } from "../typography.helpers"
import { Badge } from "../Display"
import { Heading } from "../Heading"
import { Icon } from "../Icon"
import { HStack, VStack } from "../Stack"
import { Typography } from "../Typography"

// An Effect UI span as a story (Effect UI): `CommandFlow`, the one-line chain from what the user
// did to what the Command sent back, and `StorySection`, the span's messages in time order with
// where each came from.

type Command = Extract<EffectUiSpan, { kind: "command" }>

type FlowStep = Readonly<{
	value: string
	caption: string
	title: string
	icon?: IconName
	tone?: TypographyTone
	isStrong?: boolean
}>

const flowSteps = (name: string, command: Command): ReadonlyArray<FlowStep> => {
	const source = command.source === null ? null : sourceMark(command.source, command.sourceName)
	const ending = commandEnding(command)
	const steps: ReadonlyArray<FlowStep | null> = [
		source === null
			? null
			: {
					value: source.text,
					caption: source.kind,
					title: sourceTitle(source),
					icon: source.icon,
					tone: "soft",
				},
		command.message === null
			? null
			: {
					value: command.message,
					caption: "Message",
					title: `The message whose update issued ${name}`,
					tone: "soft",
				},
		{
			value: name,
			caption: `Command · ${command.mode}`,
			title: `${name} ran in ${command.mode} mode`,
			isStrong: true,
		},
		ending !== null
			? {
					value: ending.short,
					caption: "Ended",
					title: ending.label,
					tone: ending.tone === "error" ? "error" : "muted",
				}
			: command.result === null
				? null
				: {
						value: command.result,
						caption: "Result",
						title: `The last message ${name} sent back`,
						tone: "soft",
					},
	]
	return Arr.filter(steps, (step): step is FlowStep => step !== null)
}

const FlowStepView = <M>(h: Html.H<M>, step: FlowStep) =>
	VStack(h, { gap: "0.5", shrink: true })
		.attr("title", step.title)
		.children(
			HStack(h, { gap: "1", shrink: true }).children(
				step.icon === undefined
					? null
					: Icon(h, step.icon, { size: 12, className: "shrink-0 text-muted-foreground" }),
				Typography(h, {
					size: "xs",
					mono: true,
					truncate: true,
					tone: step.tone ?? "foreground",
					weight: step.isStrong === true ? "semibold" : "normal",
				}).children(step.value),
			),
			Typography(h, { size: "3xs", tone: "muted", truncate: true }).children(step.caption),
		)

/** `click → ClickedSave → SaveOrder → SavedOrder`, each step captioned with what it is. */
export const CommandFlow = <M>(h: Html.H<M>, name: string, command: Command) => {
	const steps = flowSteps(name, command)
	return HStack(h, {
		gap: "2",
		align: "start",
		wrap: true,
		className: "rounded-md border bg-surface-sunken px-2.5 py-2",
	})
		.attrs({ role: "group", "aria-label": "How this Command came about" })
		.children(
			...Arr.flatMap(steps, (step, index) => [
				index === 0
					? null
					: Typography(h, { size: "xs", tone: "faint", mono: true, className: "shrink-0" })
							.attr("aria-hidden", "true")
							.children("→"),
				FlowStepView(h, step),
			]),
		)
}

export type StoryOptions = Readonly<{
	/** The span is a Command: every message is one it sent, and the last is its result. */
	command: Command | null
	spanName: string
}>

const StoryRow = <M>(h: Html.H<M>, step: StoryStep, isResult: boolean, options: StoryOptions) => {
	const source = step.source === null ? null : sourceMark(step.source, step.sourceName)
	// On a Command's own span the source is that Command; only the component adds something.
	const isOwn = options.command !== null && source?.text === options.spanName
	const from = Arr.join(
		Arr.filter(
			[source === null || isOwn ? null : source.text, step.component],
			(part): part is string => part !== null,
		),
		" · ",
	)
	return HStack(h, { gap: "2", shrink: true, as: "li", className: "relative py-1" }).children(
		HStack(h, {
			justify: "center",
			as: "span",
			className: "size-5 shrink-0 rounded-sm border bg-background text-muted-foreground",
		})
			.attrs({
				role: "img",
				"aria-label": source === null ? "Message" : sourceTitle(source),
				title: source === null ? "Message" : sourceTitle(source),
			})
			.children(Icon(h, source?.icon ?? "CircleIcon", { size: 12 })),
		Typography(h, { size: "xs", mono: true, truncate: true, className: "min-w-0" })
			.attr("title", step.message)
			.children(step.message),
		isResult ? Badge(h, { variant: "meta", size: "xs", className: "shrink-0" }).children("result") : null,
		from === ""
			? null
			: Typography(h, { size: "2xs", tone: "muted", truncate: true, className: "min-w-0 flex-1" })
					.attr("title", from)
					.children(from),
		Typography(h, {
			size: "3xs",
			tone: "muted",
			numeric: true,
			className: "ml-auto shrink-0 pl-2",
		})
			.attr("title", step.timestamp)
			.children(formatEventOffset(step.offsetMs)),
	)
}

/** The span's messages in the order they happened; nothing when it has none. */
export const StorySection = <M>(h: Html.H<M>, steps: ReadonlyArray<StoryStep>, options: StoryOptions) => {
	if (steps.length === 0) return null
	// A Command that was cut short sent messages, but none of them is its result.
	const result =
		options.command === null || commandEnding(options.command) !== null ? null : options.command.result
	return h.div.class("space-y-1").children(
		HStack(h, { gap: "2", align: "baseline", justify: "between" }).children(
			Heading(h, { level: 4, variant: "label" }).children("Messages (", String(steps.length), ")"),
			Typography(h, { size: "3xs", tone: "muted" }).children(
				options.command === null ? "Sent outside a Command" : "Sent by this Command",
			),
		),
		h.div.class("relative rounded-md border px-2 py-1").children(
			// The rail the source icons sit on.
			h.span.attrs({ "aria-hidden": "true", class: "absolute inset-y-3 left-4.5 w-px bg-border" }),
			h.ol.children(
				Arr.map(steps, (step, index) =>
					StoryRow(
						h,
						step,
						index === Num.decrement(steps.length) && step.message === result,
						options,
					),
				),
			),
		),
	)
}
