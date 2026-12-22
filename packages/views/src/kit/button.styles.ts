import { variants } from "@maple/ui/lib/variants"

export const buttonVariants = variants(
	"relative inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-lg border font-medium text-base outline-none transition-[scale] duration-150 ease-out active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 before:pointer-events-none before:absolute before:inset-0 before:rounded-lg-inset pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-64 data-loading:select-none data-loading:text-transparent data-loading:*:not-data-[slot=button-loading-indicator]:opacity-0 sm:text-ui [&_svg]:pointer-events-none [&_svg]:-mx-0.5 [&_svg]:shrink-0",
	{
		defaultVariants: {
			mono: false,
			shape: "default",
			size: "default",
			variant: "default",
		},
		variants: {
			size: {
				default: "h-9 px-[calc(--spacing(3)-1px)] sm:h-8 [&_svg:not([class*='size-'])]:size-3.5",
				icon: "size-9 sm:size-8 [&_svg:not([class*='size-'])]:size-3.5",
				"icon-lg": "size-10 sm:size-9 [&_svg:not([class*='size-'])]:size-4",
				"icon-sm": "size-8 sm:size-7 [&_svg:not([class*='size-'])]:size-3.5",
				"icon-xl":
					"size-11 sm:size-10 [&_svg:not([class*='size-'])]:size-5 sm:[&_svg:not([class*='size-'])]:size-4.5",
				"icon-2xs": "size-4 rounded-sm before:rounded-sm-inset [&_svg:not([class*='size-'])]:size-3",
				"icon-xs":
					"size-7 rounded-md before:rounded-md-inset sm:size-6 not-in-data-[slot=input-group]:[&_svg:not([class*='size-'])]:size-3",
				lg: "h-10 px-[calc(--spacing(3.5)-1px)] sm:h-9 [&_svg:not([class*='size-'])]:size-4",
				sm: "h-8 gap-2 px-[calc(--spacing(2.5)-1px)] sm:h-7 [&_svg:not([class*='size-'])]:size-3.5",
				xl: "h-11 px-[calc(--spacing(4)-1px)] text-lg sm:h-10 sm:text-base [&_svg:not([class*='size-'])]:size-5 sm:[&_svg:not([class*='size-'])]:size-4.5",
				// Inline chips in dense rows (tile footers, legend toggles): 11px on every breakpoint.
				"2xs": "h-5 gap-1 rounded-sm px-1.5 text-2xs before:rounded-sm-inset sm:text-2xs [&_svg:not([class*='size-'])]:size-3",
				xs: "h-7 gap-1.5 rounded-md px-[calc(--spacing(2)-1px)] text-base before:rounded-md-inset sm:h-6 sm:text-ui [&_svg:not([class*='size-'])]:size-3",
			},
			variant: {
				default:
					"not-disabled:inset-shadow-highlight border-primary bg-primary text-primary-foreground shadow-raised disabled:not-data-loading:border-transparent disabled:not-data-loading:bg-input disabled:not-data-loading:text-muted-foreground hover:bg-primary/90 active:bg-primary/90 data-pressed:bg-primary/90 *:data-[slot=button-loading-indicator]:text-primary-foreground [:active,[data-pressed]]:inset-shadow-pressed [:disabled,:active,[data-pressed]]:shadow-none before:bg-sheen [:disabled,:active,[data-pressed]]:before:bg-none",
				destructive:
					"not-disabled:inset-shadow-highlight border-destructive-solid bg-destructive-solid text-on-fill shadow-raised hover:bg-destructive-solid/90 active:bg-destructive-solid/90 data-pressed:bg-destructive-solid/90 *:data-[slot=button-loading-indicator]:text-on-fill [:active,[data-pressed]]:inset-shadow-pressed [:disabled,:active,[data-pressed]]:shadow-none before:bg-sheen [:disabled,:active,[data-pressed]]:before:bg-none",
				"destructive-outline":
					"border-input bg-popover not-dark:bg-clip-padding text-destructive-foreground shadow-raised not-disabled:not-active:not-data-pressed:before:shadow-control hover:border-destructive-a3 active:border-destructive-a3 hover:bg-destructive-a1 active:bg-destructive-a1 data-pressed:border-destructive-a3 data-pressed:bg-destructive-a1 *:data-[slot=button-loading-indicator]:text-foreground dark:bg-input/32 [:disabled,:active,[data-pressed]]:shadow-none",
				// A quiet delete beside other content ("Delete chain"): destructive ink, a wash only on hover.
				"destructive-ghost":
					"border-transparent text-destructive-foreground hover:bg-destructive-a1 active:bg-destructive-a1 data-pressed:bg-destructive-a1 *:data-[slot=button-loading-indicator]:text-foreground",
				// Add-a-row affordances ("Add threshold", "New dashboard"): an outline that reads as an empty slot.
				dashed: "active:scale-100! border-dashed border-input bg-transparent text-muted-foreground hover:bg-surface-sunken active:bg-surface-sunken hover:text-foreground active:text-foreground data-pressed:bg-surface-sunken *:data-[slot=button-loading-indicator]:text-foreground",
				// Inline code tokens, with a primary wash for user-defined values.
				chip: "border-transparent bg-surface-sunken text-muted-foreground hover:bg-surface-strong active:bg-surface-strong hover:text-foreground active:text-foreground *:data-[slot=button-loading-indicator]:text-foreground",
				"chip-primary":
					"border-transparent bg-primary-a2 text-primary hover:bg-primary-a3 active:bg-primary-a3 *:data-[slot=button-loading-indicator]:text-primary",
				// A quiet toolbar or row action: muted ink that lifts to foreground on hover, press or open.
				"ghost-muted":
					"border-transparent text-muted-foreground hover:bg-accent active:bg-accent hover:text-foreground active:text-foreground data-pressed:bg-accent data-[popup-open]:text-foreground *:data-[slot=button-loading-indicator]:text-foreground",
				// A ghost action in the primary ink ("Add attribute", "Use this org"): the accent wash on hover.
				"ghost-primary":
					"border-transparent text-primary hover:bg-accent active:bg-accent data-pressed:bg-accent *:data-[slot=button-loading-indicator]:text-foreground",
				ghost: "border-transparent text-foreground hover:bg-accent active:bg-accent data-pressed:bg-accent *:data-[slot=button-loading-indicator]:text-foreground",
				link: "border-transparent text-primary underline-offset-4 active:scale-100! hover:underline active:underline data-pressed:underline *:data-[slot=button-loading-indicator]:text-foreground",
				outline:
					"border-input bg-popover not-dark:bg-clip-padding text-foreground shadow-raised not-disabled:not-active:not-data-pressed:before:shadow-control hover:bg-surface-sunken active:bg-surface-sunken data-pressed:bg-surface-strong *:data-[slot=button-loading-indicator]:text-foreground dark:bg-input/32 dark:data-pressed:bg-input/64 dark:hover:bg-input/64 dark:active:bg-input/64 [:disabled,:active,[data-pressed]]:shadow-none",
				secondary:
					"border-transparent bg-secondary text-secondary-foreground hover:bg-secondary-hover active:bg-secondary-hover data-pressed:bg-secondary-hover dark:bg-input/80 dark:hover:bg-input dark:active:bg-input dark:data-pressed:bg-input *:data-[slot=button-loading-indicator]:text-secondary-foreground",
			},
			// Machine text on the label (ids, queries, keys): mono at regular weight.
			mono: {
				false: "",
				true: "font-mono font-normal",
			},
			// `pill` rounds fully: floating toggles and count chips over media or a canvas.
			shape: {
				default: "",
				pill: "rounded-full before:rounded-full",
			},
		},
	},
)

export const buttonLoadingIndicatorStyles = "pointer-events-none absolute"
