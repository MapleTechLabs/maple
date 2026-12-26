import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import type { AnswerTrailOptions, AnswerTrailStep } from "./answer-trail.helpers"
import { Icon } from "./Icon"
import { Pressable } from "./Pressable"

// `AnswerTrail` (Effect UI): every step flow's progress line, as `../ui/answer-trail`. A done step
// shows its answer as a receipt chip, or its checked label when it has none; the current step is
// underlined in primary. The one place a flow marks `aria-current="step"`.

export type { AnswerTrailOptions, AnswerTrailStep } from "./answer-trail.helpers"

const CHIP =
	"inline-flex max-w-full min-w-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-border bg-card py-0.5 pr-2 pl-1.5 text-foreground"

const PLAIN = "inline-flex max-w-full min-w-0 items-center gap-1.5 whitespace-nowrap text-muted-foreground"

const DoneStep = <M>(h: Html.H<M>, step: AnswerTrailStep<M>) => {
	const answer = step.answer ?? step.label
	// A chip only when it holds a real answer; a step done with no answer is its checked label.
	const hasAnswer = answer !== step.label
	const look = hasAnswer ? CHIP : PLAIN
	const check = Icon(h, "CheckIcon", { size: 12, className: "shrink-0 text-severity-info" })
	const text = h.span.class("truncate").children(answer)
	const onClick = step.onClick ?? null
	// The check is decorative, so a static step says its state in words; a button says it in its name.
	return onClick === null
		? h.span.class(look).children(check, text, h.span.class("sr-only").children(" (done)"))
		: Pressable(h, {
				label: hasAnswer ? `${answer}, go to ${step.label}` : `Go to ${step.label}`,
				className: cn(
					look,
					hasAnswer
						? "hover:bg-surface-sunken active:bg-surface-sunken"
						: "hover:text-foreground active:text-foreground",
					step.isOpen === true && "border-primary bg-surface-sunken text-foreground",
				),
				isSelected: step.isOpen,
			})
				.on("click", onClick)
				.children(check, text)
}

/** The current step is text, and a way back to it while a done one is open. */
const Current = <M>(h: Html.H<M>, step: AnswerTrailStep<M>, look: string, icon: View.Content<M> | false) => {
	const onClick = step.onClick ?? null
	return onClick === null
		? h.span.class(look).children(icon, step.label)
		: Pressable(h, { label: `Go to ${step.label}`, className: look })
				.on("click", onClick)
				.children(icon, step.label)
}

const StepBody = <M>(h: Html.H<M>, entry: AnswerTrailStep<M>) => {
	switch (entry.state) {
		case "done":
			return DoneStep(h, entry)
		case "blocked":
			return Current(
				h,
				entry,
				"inline-flex items-center gap-1.5 whitespace-nowrap font-medium text-severity-warn underline decoration-severity-warn underline-offset-4",
				Icon(h, "AlertWarningIcon", { size: 12 }),
			)
		case "current":
			return Current(
				h,
				entry,
				"whitespace-nowrap font-medium text-foreground underline decoration-primary underline-offset-4",
				false,
			)
		case "next":
			return h.span.class("whitespace-nowrap text-muted-foreground").children(entry.label)
	}
}

const Step = <M>(h: Html.H<M>, entry: AnswerTrailStep<M>) =>
	h.li
		.key(entry.label)
		.attrs({
			class: "inline-flex min-w-0 max-w-full items-center",
			"aria-current": entry.state === "current" || entry.state === "blocked" ? "step" : undefined,
		})
		.children(StepBody(h, entry))

export const AnswerTrail = <M>(h: Html.H<M>, options: AnswerTrailOptions<M>) =>
	h.ol
		.attrs({
			"aria-label": options.label ?? "Steps",
			class: cn("flex flex-wrap items-center gap-x-2 gap-y-1.5 font-sans text-xs", options.className),
			"data-slot": "answer-trail",
		})
		.children(
			Arr.flatMap(options.steps, (entry, index) =>
				index === 0
					? [Step(h, entry)]
					: [
							// An arrow, not a slash: the steps are a flow, not a path back up.
							h.li
								.key(`${entry.label}-sep`)
								.attrs({ "aria-hidden": "true", class: "inline-flex text-foreground-subtle" })
								.children(Icon(h, "ArrowRightIcon", { size: 12 })),
							Step(h, entry),
						],
			),
		)
