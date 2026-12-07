// Framework-free state, ids and helpers the Effect UI kit reads.

// The `after` strip covers the bar's offset and its shadow the scroll padding below, so rows
// scrolling past never show under the bar; a shadow adds no scroll height. A surface that is not
// `background` sets `--action-bar-backdrop`.
const ACTION_BAR_CARD_BASE =
	"z-10 mt-auto rounded-lg border bg-popover py-2 pr-2 pl-4 text-popover-foreground shadow-popup"

export const ACTION_BAR_CARD_STATIC = `relative ${ACTION_BAR_CARD_BASE}`

export const ACTION_BAR_CARD = `sticky bottom-4 ${ACTION_BAR_CARD_BASE} after:pointer-events-none after:absolute after:-inset-x-px after:top-full after:h-4 after:bg-(--action-bar-backdrop,var(--color-background)) after:shadow-backdrop-below`

// Narrow and centred, so it never lines up with the cards and reads as one more of them. It lifts
// a step in dark (the popover barely clears the page) and takes a deeper shade, so rows scrolling
// under it stay behind it without a backdrop strip. It rises in once; reduced motion just shows it.
const ACTION_BAR_PILL_BASE =
	"z-10 mt-auto mx-auto w-fit max-w-full self-center rounded-full border border-input bg-popover py-1 pr-1 pl-3.5 text-popover-foreground shadow-float before:pointer-events-none before:absolute before:inset-0 before:rounded-full before:shadow-control dark:bg-secondary animate-in fade-in-0 slide-in-from-bottom-3 zoom-in-97 duration-300 ease-out motion-reduce:animate-none"

export const ACTION_BAR_PILL_STATIC = `relative ${ACTION_BAR_PILL_BASE}`

export const ACTION_BAR_PILL = `sticky bottom-4 ${ACTION_BAR_PILL_BASE} sm:bottom-6`
