// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Heading } from "@maple/views/kit/Heading"
import { Panel } from "@maple/views/kit/Panel"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { SectionHeading } from "./SectionHeading"

// A settings tab's titled sections, the stack they sit in, and the admin-only note (Effect UI), as
// `page/kit/settings-section`.

export { INLINE_LINK_CLASS } from "../../page/kit/settings-section"

type Children<M, R = never> = ReadonlyArray<View.Content<M, R> | string>

export type SettingsSectionOptions<M> = Readonly<{
	/** The heading id: stable per section so `aria-labelledby` resolves. */
	id: string
	title: string
	description?: Children<M> | undefined
	actions?: View.Content<M> | undefined
	/** A tag set right after the title (`Coming soon`), not pushed to the far edge like `actions`. */
	badge?: View.Content<M> | undefined
	framed?: boolean | undefined
	padded?: boolean | undefined
	className?: string | undefined
	footer?: View.Content<M> | undefined
	anchorId?: string | undefined
	/** The tab's opening section, titled and described by the page header: its heading is for screen readers only. */
	isLead?: boolean | undefined
}>

export const SettingsSection = <M, R = never>(
	h: Html.H<M>,
	options: SettingsSectionOptions<M>,
	children: Children<M, R>,
) =>
	h.section
		.attrs({
			id: options.anchorId,
			"aria-labelledby": options.id,
			class: cn("flex w-full scroll-mt-6 flex-col gap-3", options.className),
		})
		.children(
			options.isLead === true
				? Heading(h, { level: 2, variant: "section", id: options.id, className: "sr-only" }).children(
						options.title,
					)
				: h.div.class("space-y-1").children(
						SectionHeading(h, {
							id: options.id,
							title: options.title,
							badge: options.badge,
							actions: options.actions,
						}),
						options.description !== undefined &&
							options.description.length > 0 &&
							Typography(h, {
								size: "sm",
								tone: "muted",
								as: "p",
								className: "font-prose",
							}).children(options.description),
					),
			(options.framed ?? true)
				? Panel(h, { padded: options.padded ?? true }).children(children)
				: children,
			options.footer,
		)

export const SettingsSections = <M, R = never>(h: Html.H<M>, children: Children<M, R>) =>
	VStack(h, { className: "w-full gap-10" }).children(children)

export const AdminOnlyNote = <M>(h: Html.H<M>, children: Children<M>, className?: string) =>
	h.p
		.class(cn(typographyClass({ size: "xs", tone: "muted", className: "font-prose" }), className))
		.children(children)

/** The centered one-line note a list section shows for empty or failed loads. */
export const SectionNote = <M>(h: Html.H<M>, text: string) => EmptyMessage(h).children(text)
