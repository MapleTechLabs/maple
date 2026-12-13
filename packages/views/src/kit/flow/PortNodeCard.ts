// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr } from "effect"
import { Badge, Separator } from "../Display"
import { Icon, type IconName } from "../Icon"
import { Pressable } from "../Pressable"
import { HStack, VStack } from "../Stack"
import { styleText } from "../style-text"
import { typographyClass } from "../typography.helpers"
import { Typography } from "../Typography"
import { FlowHandle } from "./FlowCanvas"

// `PortNodeCard` (Effect UI): a node card with an input port on top and named output ports below,
// for an editable graph (alert flows). A free output can carry a "+" that adds the next step there.

export type PortNodeTone =
	| "primary"
	| "info"
	| "warning"
	| "success"
	| "error"
	| "neutral"
	| "chart-3"
	| "chart-4"

const TONE_BAR = {
	primary: "bg-primary",
	info: "bg-info",
	warning: "bg-warning",
	success: "bg-success",
	error: "bg-severity-error",
	neutral: "bg-foreground-subtle",
	"chart-3": "bg-chart-3",
	"chart-4": "bg-chart-4",
} as const satisfies Record<PortNodeTone, string>

const TONE_TEXT = {
	primary: "text-primary",
	info: "text-info",
	warning: "text-warning",
	success: "text-success",
	error: "text-severity-error",
	neutral: "text-foreground-subtle",
	"chart-3": "text-chart-3",
	"chart-4": "text-chart-4",
} as const satisfies Record<PortNodeTone, string>

/** A tone's fill, for a mark that stands for a node kind outside its card (a palette dot). */
export const portNodeToneClass = (tone: PortNodeTone): string => TONE_BAR[tone]

/** A node kind's icon in its tone: the mark its card, the step picker and the outline share. */
export const PortNodeMark = <M>(h: Html.H<M>, name: IconName, tone: PortNodeTone) =>
	Icon(h, name, { size: 14, className: cn("shrink-0", TONE_TEXT[tone]) })

export type PortNodeOutput<M> = Readonly<{
	id: string
	/** Shown over its handle when the node has more than one output. */
	label: string
	/** The overlay's run left through this output. */
	isTaken?: boolean | undefined
	/** Nothing leaves this output yet: a "+" under it sends this to add the next step. */
	onAdd?: M | undefined
}>

export type PortNodeCardOptions<M> = Readonly<{
	nodeId: string
	tone: PortNodeTone
	/** The kind's mark before the label; absent, a tone bar stands in. */
	icon?: IconName | undefined
	/** The kind, as the card's eyebrow ("Unless", "Wait"). */
	label: string
	/** A short tag after the label ("critical", "managed"). */
	tag?: string | undefined
	/** The node's clause. */
	clause: string
	/** The clause is a prompt the person still has to fill in. */
	isPlaceholder?: boolean | undefined
	hasInput: boolean
	outputs: ReadonlyArray<PortNodeOutput<M>>
	isSelected: boolean
	/** Outputs start a connection on drag and the input accepts one. */
	isConnectable: boolean
	/** `cold`: off the path an overlay shows; `visited`: on it. */
	emphasis?: "visited" | "cold" | undefined
	/** The first problem on the node, and how many there are. */
	problem?: Readonly<{ severity: "error" | "warning"; message: string; count: number }> | undefined
	/** A run step's outcome and timing, shown under the clause. */
	note?: Readonly<{ text: string; tone: "ok" | "warn" | "crit" | "muted" }> | undefined
}>

const HANDLE = "size-2.5! min-h-0! min-w-0! border-2! border-card! bg-foreground-subtle!"
const CONNECTABLE = "cursor-crosshair hover:bg-primary! active:bg-primary!"
const TAKEN = "bg-primary!"

/** Where the n-th of `count` outputs sits along the bottom edge, as a percentage. */
export const outputOffset = (index: number, count: number): string =>
	`${Num.divideUnsafe(Num.multiply(Num.increment(index), 100), Num.increment(count))}%`

const ADD_BUTTON =
	"nodrag nopan relative grid size-5 place-items-center rounded-full border border-border-strong bg-card text-muted-foreground after:absolute after:-inset-1.5 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:border-primary-a4 hover:text-primary active:border-primary-a4 active:text-primary"

/** The "+" hanging from a free output on a short stem. */
const AddFromOutput = <M>(h: Html.H<M>, label: string, left: string, onAdd: M) =>
	VStack(h, { gap: "0", align: "center", className: "absolute top-full -translate-x-1/2" })
		.attr("style", styleText({ left }))
		.children(
			Separator(h, "vertical", "h-3 bg-border-strong"),
			Pressable(h, { label, className: ADD_BUTTON })
				.on("click", onAdd)
				.children(Icon(h, "PlusIcon", { size: 12 })),
		)

/** A "+" on an edge, placed in flow space: it puts a step between the edge's two ends. */
export const EdgeAddButton = <M>(
	h: Html.H<M>,
	options: Readonly<{ key: string; x: number; y: number; label: string; onClick: M }>,
) =>
	h.div
		.key(options.key)
		.attrs({
			class: "nodrag nopan pointer-events-auto absolute",
			style: styleText({
				transform: `translate(-50%, -50%) translate(${options.x}px, ${options.y}px)`,
			}),
		})
		.children(
			Pressable(h, { label: options.label, className: cn(ADD_BUTTON, "size-4") })
				.on("click", options.onClick)
				.children(Icon(h, "PlusIcon", { size: 10 })),
		)

/** A short note on an edge (a run count), placed in flow space; `isTaken` marks the path a run took. */
export const EdgeLabel = <M>(
	h: Html.H<M>,
	options: Readonly<{ key: string; x: number; y: number; text: string; isTaken?: boolean | undefined }>,
) =>
	h.span
		.key(options.key)
		.attrs({
			class: typographyClass({
				size: "2xs",
				tone: options.isTaken === true ? "primary" : "muted",
				className:
					"pointer-events-none absolute whitespace-nowrap rounded-sm border border-border-subtle bg-surface-float px-1 backdrop-blur-sm",
			}),
			"data-slot": "flow-edge-label",
			style: styleText({
				transform: `translate(-50%, -50%) translate(${options.x}px, ${options.y}px)`,
			}),
		})
		.children(options.text)

const ProblemLine = <M>(h: Html.H<M>, problem: NonNullable<PortNodeCardOptions<M>["problem"]>) =>
	Typography(h, {
		size: "2xs",
		tone: problem.severity === "error" ? "error" : "warning",
		className: "line-clamp-2",
	})
		.attr("data-slot", "port-node-problem")
		.children(
			problem.count > 1
				? `${problem.message} (+${Num.decrement(problem.count)} more)`
				: problem.message,
		)

/** The `FlowNode` children for one card. */
export const PortNodeCard = <M>(h: Html.H<M>, card: PortNodeCardOptions<M>): View.Children<M, never> => {
	const isMulti = card.outputs.length > 1
	const handles = Arr.map(card.outputs, (output, index) =>
		FlowHandle(
			h,
			card.nodeId,
			"source",
			"bottom",
			cn(HANDLE, card.isConnectable && CONNECTABLE, output.isTaken === true && TAKEN),
			{
				handleId: output.id,
				isConnectable: card.isConnectable,
				style: { left: outputOffset(index, card.outputs.length) },
				ariaLabel: `${card.label}: ${output.label}`,
			},
		),
	)
	const portLabels = isMulti
		? Arr.map(card.outputs, (output, index) =>
				Typography(h, {
					size: "2xs",
					tone: output.isTaken === true ? "primary" : "subtle",
					className: "pointer-events-none absolute bottom-1 -translate-x-1/2 whitespace-nowrap",
				})
					.attr("style", styleText({ left: outputOffset(index, card.outputs.length) }))
					.children(output.label),
			)
		: []
	return [
		VStack(h, {
			gap: "1",
			className: cn(
				"relative w-60 rounded-lg border bg-card px-3 pt-2.5 shadow-raised",
				isMulti ? "pb-6" : "pb-2.5",
				card.isSelected && "border-primary",
				!card.isSelected && card.problem?.severity === "error" && "border-destructive-a4",
				!card.isSelected && card.problem?.severity === "warning" && "border-warning-a4",
				card.emphasis === "cold" && "opacity-64",
			),
		}).children(
			HStack(h, { gap: "1.5", className: "min-w-0" }).children(
				card.icon === undefined
					? h.span.attrs({
							"aria-hidden": "true",
							class: cn("h-3.5 w-1 shrink-0 rounded-2xs", TONE_BAR[card.tone]),
						})
					: PortNodeMark(h, card.icon, card.tone),
				Typography(h, {
					size: "xs",
					tone: "muted",
					weight: "medium",
					truncate: true,
					className: "min-w-0",
				}).children(card.label),
				card.tag !== undefined &&
					Badge(h, { variant: "muted", size: "sm", className: "ml-auto shrink-0" }).children(
						card.tag,
					),
			),
			Typography(h, {
				size: "ui",
				tone: card.isPlaceholder === true ? "subtle" : "foreground",
				className: "line-clamp-3 break-words",
			}).children(card.clause),
			card.problem !== undefined && ProblemLine(h, card.problem),
			card.note !== undefined &&
				HStack(h, { className: "pt-0.5" }).children(
					Badge(h, { variant: card.note.tone, size: "sm" }).children(card.note.text),
				),
			...portLabels,
		),
		card.hasInput &&
			FlowHandle(h, card.nodeId, "target", "top", HANDLE, {
				isConnectable: card.isConnectable,
				ariaLabel: `${card.label}: input`,
			}),
		...handles,
		...Arr.flatMap(card.outputs, (output, index) =>
			output.onAdd === undefined || !card.isConnectable
				? []
				: [
						AddFromOutput(
							h,
							isMulti
								? `Add a step after ${card.label}: ${output.label}`
								: `Add a step after ${card.label}`,
							outputOffset(index, card.outputs.length),
							output.onAdd,
						),
					],
		),
	]
}
