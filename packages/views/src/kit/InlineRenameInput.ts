// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { INLINE_RENAME_BASE } from "../ui/inline-rename-input.helpers"
import { pageTitleStyles } from "../ui/page-layout.styles"

// `InlineRenameInput` (Effect UI): the input that stands in for a title while it is renamed, an
// underline with no box, as `../ui/inline-rename-input`.

export const InlineRenameInput = <M>(
	h: Html.H<M>,
	options: Readonly<{
		/** Draws the text in the page title's type, so the heading does not jump when it turns editable. */
		isPageTitle?: boolean | undefined
		className?: string | undefined
	}> = {},
) =>
	h.input.attrs({
		class: cn(options.isPageTitle === true && pageTitleStyles, INLINE_RENAME_BASE, options.className),
		"data-slot": "inline-rename-input",
	})
