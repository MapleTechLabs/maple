export const avatarStyles =
	"inline-flex size-8 shrink-0 select-none items-center justify-center overflow-hidden rounded-full bg-background align-middle font-medium text-xs"

export const avatarImageStyles = "size-full object-cover"

/** The hairline edge over a photo; a logo on its own surface (`fill: "none"`) goes without. */
export const avatarImageEdgeStyles =
	"after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:border after:border-border-image"

export const avatarFallbackStyles = "flex size-full items-center justify-center rounded-full bg-muted"

/** `square` is an org or workspace mark; the fallback follows the frame's corners. */
export const avatarCornerStyles = {
	round: { frame: "", fallback: "" },
	square: { frame: "rounded-md", fallback: "rounded-[inherit]" },
} as const

/** The frame behind the initials and a transparent logo. */
export const avatarFillStyles = {
	background: "",
	muted: "bg-muted",
	none: "bg-transparent",
} as const

/** The initials' type size, matched to the frame's dimensions. */
export const avatarSizeStyles = {
	xs: "text-4xs",
	sm: "text-3xs",
	default: "",
	lg: "text-sm",
} as const
