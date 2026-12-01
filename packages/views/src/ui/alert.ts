import { cn } from "@maple/ui/lib/utils"
import { alertActionStyles, alertDescriptionStyles, alertTitleStyles, alertVariants } from "./alert.styles"
import type { VariantProps } from "@maple/ui/lib/variants"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"

// The Alert callout: a toned box with an icon, title, description and an action.

type Children = ReadonlyArray<Html | string>

// A crit alert interrupts and a warning is announced politely; other tones are static callouts.
const roleOfVariant = (variant: AlertOptions["variant"]): string | null =>
	variant === "crit" ? "alert" : variant === "warn" ? "status" : null

const roleOf = (options: AlertOptions): string | null =>
	options.role === undefined ? roleOfVariant(options.variant) : options.role

export type AlertOptions = VariantProps<typeof alertVariants> & {
	readonly className?: string | undefined
	/** Defaults: crit `"alert"`, warn `"status"`, others none; `null` for no role. */
	readonly role?: string | null | undefined
}

export const alert = <M>(h: HtmlBuilder<M>, options: AlertOptions, children: Children): Html => {
	const role = roleOf(options)
	return h.div(
		[
			h.Class(cn(alertVariants({ size: options.size, variant: options.variant }), options.className)),
			h.DataAttribute("slot", "alert"),
			...(role === null ? [] : [h.Role(role)]),
		],
		children,
	)
}

const part =
	(styles: string, slot: string) =>
	<M>(
		h: HtmlBuilder<M>,
		children: Children,
		className?: string,
		attributes: ReadonlyArray<Attribute<M>> = [],
	): Html =>
		h.div([h.Class(cn(styles, className)), h.DataAttribute("slot", slot), ...attributes], children)

export const alertTitle = part(cn(alertTitleStyles, "font-prose"), "alert-title")
export const alertDescription = part(cn(alertDescriptionStyles, "font-prose"), "alert-description")
export const alertAction = part(alertActionStyles, "alert-action")
