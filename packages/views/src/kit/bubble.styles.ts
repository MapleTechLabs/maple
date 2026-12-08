import { variants } from "@maple/ui/lib/variants"

export const bubbleVariants = variants(
	"group/bubble relative flex w-fit max-w-[80%] min-w-0 flex-col gap-1 group-data-[align=end]/message:self-end data-[align=end]:self-end data-[variant=ghost]:max-w-full",
	{
		variants: {
			variant: {
				default:
					"*:data-[slot=bubble-content]:bg-primary *:data-[slot=bubble-content]:text-primary-foreground [&>[data-slot=bubble-content]:is(button,a):is(:hover,:active)]:bg-primary/80",
				secondary:
					"*:data-[slot=bubble-content]:bg-secondary *:data-[slot=bubble-content]:text-secondary-foreground [&>[data-slot=bubble-content]:is(button,a):is(:hover,:active)]:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)]",
				muted: "*:data-[slot=bubble-content]:bg-muted [&>[data-slot=bubble-content]:is(button,a):is(:hover,:active)]:bg-[color-mix(in_oklch,var(--muted),var(--foreground)_5%)]",
				tinted: "*:data-[slot=bubble-content]:bg-bubble-tinted *:data-[slot=bubble-content]:text-foreground [&>[data-slot=bubble-content]:is(button,a):is(:hover,:active)]:bg-bubble-tinted-hover",
				outline:
					"*:data-[slot=bubble-content]:border-border *:data-[slot=bubble-content]:bg-background [&>[data-slot=bubble-content]:is(button,a):is(:hover,:active)]:bg-surface-sunken [&>[data-slot=bubble-content]:is(button,a):is(:hover,:active)]:text-foreground",
				ghost: "border-none *:data-[slot=bubble-content]:rounded-none *:data-[slot=bubble-content]:bg-transparent *:data-[slot=bubble-content]:p-0 [&>[data-slot=bubble-content]:is(button,a):is(:hover,:active)]:bg-surface-sunken [&>[data-slot=bubble-content]:is(button,a):is(:hover,:active)]:text-foreground",
				destructive:
					"*:data-[slot=bubble-content]:bg-destructive-a2 *:data-[slot=bubble-content]:text-destructive dark:*:data-[slot=bubble-content]:bg-destructive-a3 [&>[data-slot=bubble-content]:is(button,a):is(:hover,:active)]:bg-destructive-a3 dark:[&>[data-slot=bubble-content]:is(button,a):is(:hover,:active)]:bg-destructive-a4",
			},
		},
		defaultVariants: {
			variant: "default",
		},
	},
)

export const bubbleGroupStyles = "flex min-w-0 flex-col gap-2"

export const bubbleContentStyles =
	"w-fit max-w-full min-w-0 overflow-hidden rounded-none border border-transparent px-2.5 py-2 text-xs leading-relaxed wrap-break-word group-data-[align=end]/bubble:self-end [button]:text-left [button,a]:outline-none [button,a]:focus-visible:border-ring [button,a]:focus-visible:ring-1 [button,a]:focus-visible:ring-ring"
