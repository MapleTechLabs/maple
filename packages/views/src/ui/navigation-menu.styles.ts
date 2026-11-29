import { anchoredPopupResizeMotion } from "./overlay/motion"
import { variants } from "@maple/ui/lib/variants"

export const navigationMenuTriggerStyle = variants(
	"bg-background hover:bg-accent active:bg-accent focus:bg-accent data-open:hover:bg-accent data-open:active:bg-accent data-open:focus:bg-accent data-open:bg-surface-sunken focus-visible:ring-ring data-popup-open:bg-surface-sunken data-popup-open:hover:bg-accent data-popup-open:active:bg-accent rounded-lg px-2.5 py-1.5 text-xs font-medium focus-visible:ring-1 focus-visible:outline-1 disabled:opacity-64 group/navigation-menu-trigger inline-flex h-9 w-max items-center justify-center disabled:pointer-events-none outline-none",
)

export const navigationMenuStyles =
	"max-w-max group/navigation-menu relative flex max-w-max flex-1 items-center justify-center"

export const navigationMenuListStyles = "gap-0 group flex flex-1 list-none items-center justify-center"

export const navigationMenuItemStyles = "relative"

export const navigationMenuTriggerGroupStyles = "group"

export const navigationMenuTriggerIconStyles =
	"ml-1 size-3 translate-y-px transition-[rotate] duration-150 ease-out group-data-open/navigation-menu-trigger:rotate-180 group-data-popup-open/navigation-menu-trigger:rotate-180"

export const navigationMenuContentStyles =
	"h-full w-auto p-1 transition-[opacity,translate] duration-200 ease-out data-ending-style:opacity-0 data-starting-style:opacity-0 data-ending-style:data-[activation-direction=left]:translate-x-[50%] data-ending-style:data-[activation-direction=right]:translate-x-[-50%] data-starting-style:data-[activation-direction=left]:translate-x-[-50%] data-starting-style:data-[activation-direction=right]:translate-x-[50%] motion-reduce:data-starting-style:translate-x-0 motion-reduce:data-ending-style:translate-x-0 **:data-[slot=navigation-menu-link]:focus:ring-0 **:data-[slot=navigation-menu-link]:focus:outline-none"

export const navigationMenuPositionerStyles =
	"isolate z-55 h-(--positioner-height) w-(--positioner-width) max-w-(--available-width) transition-[top,left,right,bottom] duration-200 ease-out data-instant:transition-none data-[side=bottom]:before:top-[-10px] data-[side=bottom]:before:right-0 data-[side=bottom]:before:left-0"

export const navigationMenuPopupStyles = `${anchoredPopupResizeMotion} relative h-(--popup-height) w-(--popup-width) xs:w-(--popup-width) rounded-xl border bg-popover not-dark:bg-clip-padding text-popover-foreground shadow-popup outline-none before:pointer-events-none before:absolute before:inset-0 before:rounded-xl-inset before:shadow-control`

export const navigationMenuViewportStyles = "relative size-full overflow-hidden"

export const navigationMenuLinkStyles =
	"data-active:focus:bg-accent data-active:hover:bg-accent data-active:active:bg-accent data-active:bg-surface-sunken focus-visible:ring-ring hover:bg-accent active:bg-accent focus:bg-accent flex items-center gap-2 rounded-lg p-2 text-xs outline-none focus-visible:ring-1 focus-visible:outline-1 [&_svg:not([class*='size-'])]:size-4 [[data-slot=navigation-menu-content]_&]:rounded-lg"
