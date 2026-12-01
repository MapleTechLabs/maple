import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { badge, separator } from "../../ui/display"
import { icon, type IconName } from "../../ui/icon"
import { pressable } from "../../ui/pressable"
import { hstack, vstack } from "../../ui/stack"
import { typography } from "../../ui/typography"
import { flowHandle } from "./view"

// A node card for an editable graph (alert flows): the kind's mark and label, its clause as the
// line that is read, one input handle on top and one connectable output handle per named port
// along the bottom. A free output can carry a "+" that adds the next step from there.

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
export const portNodeMark = <M>(h: HtmlBuilder<M>, name: IconName, tone: PortNodeTone): Html =>
	icon(h, name, { size: 14, className: cn("shrink-0", TONE_TEXT[tone]) })

export interface PortNodeOutput<M> {
	readonly id: string
	/** Shown over its handle when the node has more than one output. */
	readonly label: string
	/** The overlay's run left through this output. */
	readonly isTaken?: boolean
	/** Nothing leaves this output yet: a "+" under it sends this to add the next step. */
	readonly onAdd?: M
}

export interface PortNodeCardOptions<M> {
	readonly nodeId: string
	readonly tone: PortNodeTone
	/** The kind's mark before the label; absent, a tone bar stands in. */
	readonly icon?: IconName
	/** The kind, as the card's eyebrow ("Unless", "Wait"). */
	readonly label: string
	/** A short tag after the label ("critical", "managed"). */
	readonly tag?: string
	/** The node's clause. */
	readonly clause: string
	/** The clause is a prompt the person still has to fill in. */
	readonly isPlaceholder?: boolean
	readonly hasInput: boolean
	readonly outputs: ReadonlyArray<PortNodeOutput<M>>
	readonly isSelected: boolean
	/** Outputs start a connection on drag and the input accepts one. */
	readonly isConnectable: boolean
	/** `cold`: off the path an overlay shows; `visited`: on it. */
	readonly emphasis?: "visited" | "cold"
	/** The first problem on the node, and how many there are. */
	readonly problem?: {
		readonly severity: "error" | "warning"
		readonly message: string
		readonly count: number
	}
	/** A run step's outcome and timing, shown under the clause. */
	readonly note?: { readonly text: string; readonly tone: "ok" | "warn" | "crit" | "muted" }
}

const HANDLE = "size-2.5! min-h-0! min-w-0! border-2! border-card! bg-foreground-subtle!"
const CONNECTABLE = "cursor-crosshair hover:bg-primary! active:bg-primary!"
const TAKEN = "bg-primary!"

/** Where the n-th of `count` outputs sits along the bottom edge, as a percentage. */
export const outputOffset = (index: number, count: number): string => `${((index + 1) * 100) / (count + 1)}%`

const ADD_BUTTON =
	"nodrag nopan grid size-5 place-items-center rounded-full border border-border-strong bg-card text-muted-foreground hover:border-primary-a4 hover:text-primary active:border-primary-a4 active:text-primary"

/** The "+" hanging from a free output on a short stem. */
const addFromOutput = <M>(h: HtmlBuilder<M>, label: string, left: string, onAdd: M): Html =>
	vstack(
		h,
		{
			gap: "0",
			align: "center",
			className: "absolute top-full -translate-x-1/2",
			attributes: [h.Style({ left })],
		},
		[
			separator(h, "vertical", "h-3 bg-border-strong"),
			pressable(
				h,
				{
					label,
					className: ADD_BUTTON,
					attributes: [h.OnClick(onAdd, { propagation: "Stop" })],
				},
				[icon(h, "PlusIcon", { size: 12 })],
			),
		],
	)

/** A "+" on an edge, placed in flow space: it puts a step between the edge's two ends. */
export const edgeAddButton = <M>(
	h: HtmlBuilder<M>,
	options: {
		readonly key: string
		readonly x: number
		readonly y: number
		readonly label: string
		readonly onClick: M
	},
): Html =>
	h.keyed("div")(
		options.key,
		[
			h.Class("nodrag nopan pointer-events-auto absolute"),
			h.Style({ transform: `translate(-50%, -50%) translate(${options.x}px, ${options.y}px)` }),
		],
		[
			pressable(
				h,
				{
					label: options.label,
					className: cn(ADD_BUTTON, "size-4"),
					attributes: [h.OnClick(options.onClick, { propagation: "Stop" })],
				},
				[icon(h, "PlusIcon", { size: 10 })],
			),
		],
	)

const problemLine = <M>(h: HtmlBuilder<M>, problem: NonNullable<PortNodeCardOptions<M>["problem"]>): Html =>
	typography(
		h,
		{
			size: "2xs",
			tone: problem.severity === "error" ? "error" : "warning",
			className: "line-clamp-2",
			attributes: [h.DataAttribute("slot", "port-node-problem")],
		},
		[problem.count > 1 ? `${problem.message} (+${problem.count - 1} more)` : problem.message],
	)

/** The `flowNode` children for one card. */
export const portNodeCard = <M>(h: HtmlBuilder<M>, card: PortNodeCardOptions<M>): ReadonlyArray<Html> => {
	const isMulti = card.outputs.length > 1
	const handles = Arr.map(card.outputs, (output, index) =>
		flowHandle(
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
				typography(
					h,
					{
						size: "2xs",
						tone: output.isTaken === true ? "primary" : "subtle",
						className: "pointer-events-none absolute bottom-1 -translate-x-1/2 whitespace-nowrap",
						attributes: [h.Style({ left: outputOffset(index, card.outputs.length) })],
					},
					[output.label],
				),
			)
		: []
	return [
		vstack(
			h,
			{
				gap: "1",
				className: cn(
					"relative w-60 rounded-lg border bg-card px-3 pt-2.5 shadow-raised",
					isMulti ? "pb-6" : "pb-2.5",
					card.isSelected && "border-primary",
					!card.isSelected && card.problem?.severity === "error" && "border-destructive-a4",
					!card.isSelected && card.problem?.severity === "warning" && "border-warning-a4",
					card.emphasis === "cold" && "opacity-64",
				),
			},
			[
				hstack(h, { gap: "1.5", className: "min-w-0" }, [
					card.icon === undefined
						? h.span([
								h.AriaHidden(true),
								h.Class(cn("h-3.5 w-1 shrink-0 rounded-2xs", TONE_BAR[card.tone])),
							])
						: portNodeMark(h, card.icon, card.tone),
					typography(
						h,
						{ size: "xs", tone: "muted", weight: "medium", truncate: true, className: "min-w-0" },
						[card.label],
					),
					...(card.tag === undefined
						? []
						: [
								badge(h, { variant: "muted", size: "sm", className: "ml-auto shrink-0" }, [
									card.tag,
								]),
							]),
				]),
				typography(
					h,
					{
						size: "ui",
						tone: card.isPlaceholder === true ? "subtle" : "foreground",
						className: "line-clamp-3 break-words",
					},
					[card.clause],
				),
				...(card.problem === undefined ? [] : [problemLine(h, card.problem)]),
				...(card.note === undefined
					? []
					: [
							hstack(h, { className: "pt-0.5" }, [
								badge(h, { variant: card.note.tone, size: "sm" }, [card.note.text]),
							]),
						]),
				...portLabels,
			],
		),
		...(card.hasInput
			? [
					flowHandle(h, card.nodeId, "target", "top", HANDLE, {
						isConnectable: card.isConnectable,
						ariaLabel: `${card.label}: input`,
					}),
				]
			: []),
		...handles,
		...Arr.flatMap(card.outputs, (output, index) =>
			output.onAdd === undefined || !card.isConnectable
				? []
				: [
						addFromOutput(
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
