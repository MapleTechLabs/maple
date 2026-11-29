import { anchoredPopupMotion } from "./overlay/motion"

export const hoverCardPositionerStyles = "isolate z-55"

export const hoverCardContentStyles = `${anchoredPopupMotion} relative w-64 rounded-xl border bg-popover not-dark:bg-clip-padding p-2.5 text-popover-foreground text-xs/relaxed shadow-popup outline-hidden before:pointer-events-none before:absolute before:inset-0 before:rounded-xl-inset before:shadow-control`
