import { anchoredPopupMotion } from "./overlay/motion"

export const dropdownMenuPositionerStyles = "isolate z-55 outline-none"

/** Menu surface: the border and inner highlight the rest of the popup family draws. */
const MENU_SURFACE =
	"relative rounded-xl border bg-popover not-dark:bg-clip-padding p-1 text-popover-foreground shadow-popup before:pointer-events-none before:absolute before:inset-0 before:rounded-xl-inset before:shadow-control"

// `starting:` covers `menuPopup`, which renders without Base UI's transition attributes.
export const dropdownMenuContentStyles = `${anchoredPopupMotion} starting:scale-96 starting:opacity-0 motion-reduce:starting:scale-100 ${MENU_SURFACE} min-w-32 max-h-(--available-height) w-(--anchor-width) overflow-x-hidden overflow-y-auto outline-none data-closed:overflow-hidden`

export const dropdownMenuLabelStyles =
	"px-2 py-1.5 font-medium text-muted-foreground text-xs data-[inset]:pl-8"

/** The row metrics every menu row shares: the select and combobox row size, 13px chrome. */
const MENU_ROW =
	"relative flex min-h-8 cursor-default select-none items-center gap-2 rounded-lg py-1 text-base outline-hidden sm:min-h-7 sm:text-ui [&_svg:not([class*='size-'])]:size-4 sm:[&_svg:not([class*='size-'])]:size-3.5 [&_svg]:pointer-events-none [&_svg]:shrink-0"

export const dropdownMenuItemStyles = `group/dropdown-menu-item ${MENU_ROW} px-2 data-highlighted:bg-accent data-highlighted:text-accent-foreground not-data-[variant=destructive]:data-highlighted:**:text-accent-foreground data-[variant=destructive]:text-destructive data-[variant=destructive]:data-highlighted:bg-destructive-a2 dark:data-[variant=destructive]:data-highlighted:bg-destructive-a3 data-[variant=destructive]:data-highlighted:text-destructive data-[variant=destructive]:*:[svg]:text-destructive data-disabled:pointer-events-none data-disabled:opacity-64 data-[inset]:pl-8`

/** For an item whose parent does not track the highlight (`isHighlighted` unset): focus marks it. */
export const dropdownMenuItemFocusHighlightStyles =
	"focus:bg-accent focus:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground data-[variant=destructive]:focus:bg-destructive-a2 dark:data-[variant=destructive]:focus:bg-destructive-a3 data-[variant=destructive]:focus:text-destructive"

export const dropdownMenuSubTriggerStyles = `${MENU_ROW} px-2 data-highlighted:bg-accent data-highlighted:text-accent-foreground data-highlighted:**:text-accent-foreground data-open:bg-accent data-open:text-accent-foreground data-popup-open:bg-accent data-popup-open:text-accent-foreground data-[inset]:pl-8`

export const dropdownMenuSubTriggerIconStyles = "ml-auto"

// Submenus open and close in one frame, as Linear and macOS do: no enter scale to mirror on exit.
export const dropdownMenuSubContentStyles = "transition-none min-w-[96px] w-auto"

export const dropdownMenuCheckboxItemStyles = `${MENU_ROW} pr-8 pl-2 data-highlighted:bg-accent data-highlighted:text-accent-foreground data-highlighted:**:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-64`

export const dropdownMenuRadioItemStyles = dropdownMenuCheckboxItemStyles

export const dropdownMenuCheckboxItemIndicatorStyles =
	"pointer-events-none absolute right-2 flex items-center justify-center"

export const dropdownMenuRadioItemIndicatorStyles = dropdownMenuCheckboxItemIndicatorStyles

export const dropdownMenuSeparatorStyles = "bg-border -mx-1 my-1 h-px"

export const dropdownMenuShortcutStyles =
	"text-muted-foreground group-focus/dropdown-menu-item:text-accent-foreground group-data-highlighted/dropdown-menu-item:text-accent-foreground ml-auto text-xs tracking-overline"
