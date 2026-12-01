import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { badge } from "../../ui/display"
import { hstack, vstack } from "../../ui/stack"
import { typography } from "../../ui/typography"
import { flowHandle } from "./view"

// A node card for an editable graph (alert flows): a kind label on a tone bar, a short clause,
// one input handle on top and one connectable output handle per named port along the bottom.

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

/** A tone's fill, for a mark that stands for a node kind outside its card (a palette dot). */
export const portNodeToneClass = (tone: PortNodeTone): string => TONE_BAR[tone]

export interface PortNodeOutput {
	readonly id: string
	/** Shown over its handle when the node has more than one output. */
	readonly label: string
	/** The overlay's run left through this output. */
	readonly isTaken?: boolean
}

export interface PortNodeCardOptions {
	readonly nodeId: string
	readonly tone: PortNodeTone
	/** The kind, as the card's eyebrow ("Unless", "Wait"). */
	readonly label: string
	/** A short tag after the label ("critical", "managed"). */
	readonly tag?: string
	/** The node's clause. */
	readonly clause: string
	/** The clause is a prompt the person still has to fill in. */
	readonly isPlaceholder?: boolean
	readonly hasInput: boolean
	readonly outputs: ReadonlyArray<PortNodeOutput>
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

const problemLine = <M>(h: HtmlBuilder<M>, problem: NonNullable<PortNodeCardOptions["problem"]>): Html =>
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
export const portNodeCard = <M>(h: HtmlBuilder<M>, card: PortNodeCardOptions): ReadonlyArray<Html> => {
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
					"relative w-56 rounded-lg border bg-card px-3 pt-2.5 shadow-raised",
					isMulti ? "pb-6" : "pb-2.5",
					card.isSelected && "border-primary",
					!card.isSelected && card.problem?.severity === "error" && "border-destructive-a4",
					!card.isSelected && card.problem?.severity === "warning" && "border-warning-a4",
					card.emphasis === "cold" && "opacity-64",
				),
			},
			[
				hstack(h, { gap: "2", className: "min-w-0" }, [
					h.span([
						h.AriaHidden(true),
						h.Class(cn("h-3.5 w-1 shrink-0 rounded-2xs", TONE_BAR[card.tone])),
					]),
					typography(h, { size: "xs", weight: "medium", truncate: true, className: "min-w-0" }, [
						card.label,
					]),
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
						size: "xs",
						tone: card.isPlaceholder === true ? "subtle" : "muted",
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
	]
}
