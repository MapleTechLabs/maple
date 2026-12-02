import { cn } from "@maple/ui/lib/utils"

// The framework-free part of `./control-card`: what Effect UI code takes from it.

// `ControlCard`: a bordered option card with a visible kit radio or checkbox, the whole card its
// click target. Unlike `choiceCard`, the control stays drawn (the create-role, add-target and
// source-signal pickers).

export type ControlCardTone = "neutral" | "primary"

const FRAME = "flex cursor-pointer items-start gap-2.5 rounded-md border p-3 font-normal"

const UNCHECKED =
	"hover:border-border-strong active:border-border-strong hover:bg-surface-sunken active:bg-surface-sunken"

const CHECKED = {
	neutral: "border-border-strong bg-surface-strong",
	primary: "border-primary-a4 bg-primary-a1",
} as const satisfies Record<ControlCardTone, string>

/** The card frame's classes: checked in the tone, otherwise the hover surface. */
export const controlCardClass = (isChecked: boolean, tone: ControlCardTone): string =>
	cn(FRAME, isChecked ? CHECKED[tone] : UNCHECKED)
