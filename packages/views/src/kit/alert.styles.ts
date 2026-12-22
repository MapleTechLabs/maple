import { variants } from "@maple/ui/lib/variants"

// The text column is `minmax(0, 1fr)`: a bare `1fr` grows to a nowrap line (a sha and commit
// subject) and pushes the callout past a phone's edge.
export const alertVariants = variants(
	"relative grid w-full items-start gap-x-2 gap-y-0.5 rounded-md border p-3 text-card-foreground text-sm has-[>svg]:has-data-[slot=alert-action]:grid-cols-[calc(var(--spacing)*4)_minmax(0,1fr)_auto] has-[>svg]:grid-cols-[calc(var(--spacing)*4)_minmax(0,1fr)] has-data-[slot=alert-action]:grid-cols-[minmax(0,1fr)_auto] has-[>svg]:gap-x-2 [&>svg]:h-lh [&>svg]:w-4",
	{
		defaultVariants: {
			size: "default",
			variant: "default",
		},
		variants: {
			size: {
				default: "",
				// Inline callout inside a form, panel or chat turn.
				sm: "px-2.5 py-1.5 text-xs [&>svg]:w-3.5",
			},
			// A toned box: `-a2` fill, `-a3` edge (design rules), the same as `toneBoxClass`.
			variant: {
				default: "bg-transparent dark:bg-input/32 [&>svg]:text-muted-foreground",
				crit: "border-severity-error-a3 bg-severity-error-a2 [&>svg]:text-severity-error",
				// Info reads blue here, so it stays apart from `ok`.
				info: "border-severity-debug-a3 bg-severity-debug-a2 [&>svg]:text-severity-debug",
				done: "border-severity-debug-a3 bg-severity-debug-a2 [&>svg]:text-severity-debug",
				ok: "border-severity-info-a3 bg-severity-info-a2 [&>svg]:text-severity-info",
				warn: "border-severity-warn-a3 bg-severity-warn-a2 [&>svg]:text-severity-warn",
			},
		},
	},
)

export const alertTitleStyles = "font-medium [svg~&]:col-start-2"

// Text with a link or a date in it flows as one sentence; only block children stack, 10px apart.
export const alertDescriptionStyles =
	"text-muted-foreground [svg~&]:col-start-2 [&>:is(p,div,ul)+:is(p,div,ul)]:mt-2.5"

export const alertActionStyles =
	"flex gap-1 max-sm:col-start-2 max-sm:mt-2 sm:row-start-1 sm:row-end-3 sm:self-center sm:[[data-slot=alert-description]~&]:col-start-2 sm:[[data-slot=alert-title]~&]:col-start-2 sm:[svg~&]:col-start-2 sm:[svg~[data-slot=alert-description]~&]:col-start-3 sm:[svg~[data-slot=alert-title]~&]:col-start-3"
