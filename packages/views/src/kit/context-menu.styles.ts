import { anchoredPopupMotion } from "./overlay/motion"

export const contextMenuTriggerStyles = "select-none"

export const contextMenuPositionerStyles = "isolate z-55 outline-none"

export const contextMenuContentStyles = `${anchoredPopupMotion} relative min-w-36 max-h-(--available-height) overflow-x-hidden overflow-y-auto overscroll-contain scroll-py-1 rounded-xl border bg-popover not-dark:bg-clip-padding p-1 text-popover-foreground shadow-popup outline-none before:pointer-events-none before:absolute before:inset-0 before:rounded-xl-inset before:shadow-control`

/** The row metrics every menu row shares: the select and combobox row size, 13px chrome. */
const MENU_ROW =
	"relative flex min-h-8 cursor-default select-none items-center gap-2 rounded-lg-inset px-2 py-1 text-base outline-hidden data-[inset]:pl-8 sm:min-h-7 sm:text-ui [&_svg:not([class*='size-'])]:size-4 sm:[&_svg:not([class*='size-'])]:size-3.5 [&_svg]:pointer-events-none [&_svg]:shrink-0"

export const contextMenuItemStyles = `group/context-menu-item ${MENU_ROW} data-highlighted:bg-accent data-highlighted:text-accent-foreground not-data-[variant=destructive]:data-highlighted:*:[svg]:text-accent-foreground data-[variant=destructive]:text-destructive data-[variant=destructive]:data-highlighted:bg-destructive-a2 dark:data-[variant=destructive]:data-highlighted:bg-destructive-a3 data-[variant=destructive]:data-highlighted:text-destructive data-[variant=destructive]:*:[svg]:text-destructive data-disabled:pointer-events-none data-disabled:opacity-64`

export const contextMenuSubTriggerStyles = `${MENU_ROW} data-highlighted:bg-accent data-highlighted:text-accent-foreground data-open:bg-accent data-open:text-accent-foreground data-popup-open:bg-accent data-popup-open:text-accent-foreground`

export const contextMenuSubTriggerIconStyles = "ml-auto"

export const contextMenuSeparatorStyles = "bg-border -mx-1 my-1 h-px"

export const contextMenuShortcutStyles =
	"text-muted-foreground group-data-highlighted/context-menu-item:text-accent-foreground ml-auto text-xs tracking-overline"
