import { anchoredPopupMotion } from "./overlay/motion"
import { popupSurfaceStyles } from "./popup-surface.styles"

export const hoverCardPositionerStyles = "isolate z-55"

export const hoverCardContentStyles = `${anchoredPopupMotion} ${popupSurfaceStyles} relative w-64 rounded-lg before:rounded-lg-inset p-2.5 text-xs/relaxed outline-hidden`
