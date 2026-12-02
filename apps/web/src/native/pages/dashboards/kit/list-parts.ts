// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Shared by the dashboards list and the template gallery: section headers and the toolbar search. */
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { FillRule } from "@maple/views/kit/Rule"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"

/** Heading, count, rule, note. */
export const ListSectionHeader = <M>(
	h: Html.H<M>,
	options: Readonly<{ title: string; count: number; accent?: boolean; note?: string; className?: string }>,
) =>
	h.div
		.class(cn("flex items-center gap-2 pb-2", options.className))
		.children(
			Eyebrow(h, { variant: "label", as: "h3" }, [options.title]),
			h.span
				.class(
					cn(
						typographyClass({ size: "2xs", mono: true }),
						options.accent === true ? "text-primary" : "text-muted-foreground",
					),
				)
				.children(String(options.count)),
			FillRule(h),
			options.note !== undefined &&
				Typography(h, { size: "2xs", tone: "muted" }).children(options.note),
		)

/** The search input at the toolbar size; the clear button empties the draft. */
export const ToolbarSearch = <M>(
	h: Html.H<M>,
	options: Readonly<{
		id: string
		draft: string
		placeholder: string
		className: string
		onInput: (value: string) => M
	}>,
) =>
	SearchInput(h, {
		id: options.id,
		size: "sm",
		className: cn("max-w-sm", options.className),
		placeholder: options.placeholder,
		value: options.draft,
		onInput: options.onInput,
		onClear: options.onInput(""),
	})
