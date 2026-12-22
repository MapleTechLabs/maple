/**
 * What every popup draws: border, fill, clip, shadow and the lit inner edge. The caller sets the
 * position and the radius, as `rounded-lg before:rounded-lg-inset`.
 */
export const popupSurfaceStyles =
	"border border-popup-edge bg-popover not-dark:bg-clip-padding text-popover-foreground shadow-popup before:pointer-events-none before:absolute before:inset-0 before:shadow-control"
