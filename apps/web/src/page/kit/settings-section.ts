import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { heading } from "@maple/views/ui/heading"
import { panel } from "@maple/views/ui/panel"
import { sectionHeading } from "./section-heading"
import { emptyMessage } from "@maple/views/ui/empty"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { vstack } from "@maple/views/ui/stack"

// A settings tab's titled sections, the stack they sit in, and the admin-only note.

type Children = ReadonlyArray<Html | string>

export type SettingsSectionOptions = Readonly<{
	/** The heading id: stable per section so `aria-labelledby` resolves. */
	id: string
	title: string
	description?: Children | undefined
	actions?: Html | undefined
	/** A tag set right after the title (`Coming soon`), not pushed to the far edge like `actions`. */
	badge?: Html | undefined
	framed?: boolean | undefined
	padded?: boolean | undefined
	className?: string | undefined
	footer?: Html | undefined
	anchorId?: string | undefined
	/** The tab's opening section, titled and described by the page header: its heading is for screen readers only. */
	isLead?: boolean | undefined
}>

const descriptionOf = <M>(h: HtmlBuilder<M>, description: Children | undefined): ReadonlyArray<Html> =>
	description === undefined || description.length === 0
		? []
		: [typography(h, { size: "sm", tone: "muted", as: "p", className: "font-prose" }, description)]

/** The lead section's heading: hidden, the page header already shows its title and description. */
const leadHeader = <M>(h: HtmlBuilder<M>, options: SettingsSectionOptions): Html =>
	heading(h, { level: 2, variant: "section", id: options.id, className: "sr-only" }, [options.title])

export const settingsSection = <M>(
	h: HtmlBuilder<M>,
	options: SettingsSectionOptions,
	children: Children,
): Html =>
	h.section(
		[
			...(options.anchorId === undefined ? [] : [h.Id(options.anchorId)]),
			h.AriaLabelledBy(options.id),
			h.Class(cn("flex w-full scroll-mt-6 flex-col gap-3", options.className)),
		],
		[
			options.isLead === true
				? leadHeader(h, options)
				: h.div(
						[h.Class("space-y-1")],
						[
							sectionHeading(h, {
								id: options.id,
								title: options.title,
								badge: options.badge,
								actions: options.actions,
							}),
							...descriptionOf(h, options.description),
						],
					),
			...((options.framed ?? true)
				? [panel(h, { padded: options.padded ?? true }, children)]
				: children),
			...(options.footer === undefined ? [] : [options.footer]),
		],
	)

export const settingsSections = <M>(h: HtmlBuilder<M>, children: Children): Html =>
	vstack(h, { className: "w-full gap-10" }, children)

export const adminOnlyNote = <M>(h: HtmlBuilder<M>, children: Children, className?: string): Html =>
	h.p(
		[h.Class(cn(typographyClass({ size: "xs", tone: "muted", className: "font-prose" }), className))],
		children,
	)

/** The one inline link style across settings: primary text, underlined on hover. */
export const INLINE_LINK_CLASS = "text-primary underline-offset-4 hover:underline active:underline"

/** The centered one-line note a list section shows for empty or failed loads. */
export const sectionNote = <M>(h: HtmlBuilder<M>, text: string): Html => emptyMessage(h, {}, [text])
