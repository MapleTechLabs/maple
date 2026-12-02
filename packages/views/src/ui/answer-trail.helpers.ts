// The framework-free part of `./answer-trail`: what Effect UI code takes from it.

// `AnswerTrail`: every step flow's progress line (connect pages, setup dialogs, onboarding). A done
// step shows the answer it was given as a receipt chip, the current step is underlined in primary.
// The one place a flow marks `aria-current="step"`; `maple/one-step-trail` keeps it that way.

export type AnswerTrailStep<M> = Readonly<{
	label: string
	state: "done" | "current" | "next" | "blocked"
	/** What a done step was answered with ("us-east-1"); the label when absent. */
	answer?: string | null
	/** Reopens a done step. */
	onClick?: M | null
}>

export type AnswerTrailOptions<M> = Readonly<{
	steps: ReadonlyArray<AnswerTrailStep<M>>
	/** The list's accessible name. */
	label?: string
	className?: string
}>
