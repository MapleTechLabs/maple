// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import type { AlertOptions as FoldkitAlertOptions } from "../ui/alert.helpers"
import {
	alertActionStyles,
	alertDescriptionStyles,
	alertTitleStyles,
	alertVariants,
} from "../ui/alert.styles"

// The Alert callout (Effect UI): a toned box with an icon, title, description and an action, as
// `../ui/alert` draws it. Each part returns its builder: the caller adds the children.

export type AlertOptions = Omit<FoldkitAlertOptions, "role"> &
	Readonly<{
		/** Defaults: crit `"alert"`, warn `"status"`, others none; `null` for no role. */
		role?: Html.AriaRole | null | undefined
	}>

// A crit alert interrupts and a warning is announced politely; other tones are static callouts.
const roleOf = (options: AlertOptions): Html.AriaRole | undefined => {
	if (options.role !== undefined) return options.role ?? undefined
	return options.variant === "crit" ? "alert" : options.variant === "warn" ? "status" : undefined
}

export const Alert = <M>(h: Html.H<M>, options: AlertOptions) =>
	h.div.attrs({
		class: cn(alertVariants({ size: options.size, variant: options.variant }), options.className),
		"data-slot": "alert",
		role: roleOf(options),
	})

const part =
	(styles: string, slot: string) =>
	<M>(h: Html.H<M>, className?: string) =>
		h.div.attrs({ class: cn(styles, className), "data-slot": slot })

export const AlertTitle = part(cn(alertTitleStyles, "font-prose"), "alert-title")
export const AlertDescription = part(cn(alertDescriptionStyles, "font-prose"), "alert-description")
export const AlertAction = part(alertActionStyles, "alert-action")
