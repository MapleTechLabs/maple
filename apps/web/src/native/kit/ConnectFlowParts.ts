// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { HStack, type StackOptions, VStack } from "@maple/views/kit/Stack"
import { cn } from "@maple/ui/lib/utils"
import { Typography } from "@maple/views/kit/Typography"

// Connect-flow pieces the integration cards share (Effect UI), as `page/kit/connect-flow`'s
// `whereToFind` and `page/integrations/kit/notice`.

/** A quiet external link to where a credential is made, beside its field's label. */
export const WhereToFind = <M>(h: Html.H<M>, label: string, href: string) =>
	h.a
		.attrs({
			href,
			target: "_blank",
			rel: "noreferrer",
			class: "inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground active:text-foreground",
		})
		.children(label, Icon(h, "ExternalLinkIcon", { size: 12 }))

/** One line of integration state ("Railway is not connected.") with an optional trailing action. */
export const IntegrationNotice = <M>(
	h: Html.H<M>,
	options: Readonly<{ message: View.Content<M> | string; action?: View.Content<M> | undefined }>,
) =>
	Panel(h, { padded: true, className: "flex-row items-center justify-between gap-4" }).children(
		Typography(h, { size: "sm", tone: "muted" }).children(options.message),
		options.action,
	)

type BoxOptions = StackOptions & Readonly<{ direction?: "row" | "column" }>

const box = <M>(h: Html.H<M>, options: BoxOptions, look: string) => {
	const { direction, className, ...stack } = options
	const merged = { ...stack, className: cn(look, className) }
	return direction === "row" ? HStack(h, merged) : VStack(h, merged)
}

/** A filled box inside a step (a guide, a wait): rounded, sunken, padded; a column unless `direction` says row. */
export const SunkenBox = <M>(h: Html.H<M>, options: BoxOptions = {}) =>
	box(h, options, "rounded-md bg-surface-sunken p-4")

/** A bordered box inside a step (a list of accounts, one account); `padded` pads it. */
export const OutlinedBox = <M>(h: Html.H<M>, options: BoxOptions & Readonly<{ padded?: boolean }> = {}) => {
	const { padded, ...rest } = options
	return box(
		h,
		rest,
		padded === true ? "rounded-md border border-border p-3" : "rounded-md border border-border",
	)
}

/** The warning mark that leads a notice's first line. */
export const NoticeWarnIcon = <M>(h: Html.H<M>) =>
	Icon(h, "CircleWarningIcon", { size: 14, className: "mt-0.5 shrink-0 text-severity-warn" })

/** One account an authorization found, in a bordered row: its name on the left, its Connect on the right. */
export const AccountChoiceRow = <M>(h: Html.H<M>) =>
	OutlinedBox(h, {
		direction: "row",
		gap: "3",
		align: "center",
		justify: "between",
		wrap: true,
		padded: true,
	})

/** A section set off from the content above it by a full-width rule, its children stacked 12px apart. */
export const RuledSection = <M>(h: Html.H<M>) =>
	VStack(h, { gap: "3", className: "border-t border-border pt-5" })
