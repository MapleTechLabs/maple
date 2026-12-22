import { tooltipPopupMotion } from "./overlay/motion"
import { popupSurfaceStyles } from "./popup-surface.styles"

export const tooltipPositionerStyles =
	"z-55 h-(--positioner-height) w-(--positioner-width) max-w-(--available-width)"

export const tooltipPopupStyles = `${tooltipPopupMotion} ${popupSurfaceStyles} relative flex h-(--popup-height,auto) w-(--popup-width,auto) text-balance rounded-md before:rounded-md-inset text-xs`

export const tooltipViewportStyles =
	"relative size-full overflow-clip px-(--viewport-inline-padding) py-1 [--viewport-inline-padding:--spacing(2)] data-instant:transition-none **:data-current:data-ending-style:opacity-0 **:data-current:data-starting-style:opacity-0 **:data-previous:data-ending-style:opacity-0 **:data-previous:data-starting-style:opacity-0 **:data-current:w-[calc(var(--popup-width)-2*var(--viewport-inline-padding)-2px)] **:data-previous:w-[calc(var(--popup-width)-2*var(--viewport-inline-padding)-2px)] **:data-previous:truncate **:data-current:opacity-100 **:data-previous:opacity-100 **:data-current:transition-opacity **:data-previous:transition-opacity"
