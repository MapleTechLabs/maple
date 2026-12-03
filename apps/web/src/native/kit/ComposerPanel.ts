// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Panel } from "@maple/views/kit/Panel"

// A comment composer's frame (Effect UI): a small panel that rings like a focused input while its
// textarea has focus, and dims while the comment posts.

export const ComposerPanel = <M>(h: Html.H<M>, options: Readonly<{ isPosting: boolean }>) =>
	Panel(h, {
		padded: "sm",
		className: cn(
			"flex-row gap-3 overflow-visible",
			"focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/24",
			options.isPosting && "opacity-60",
		),
	})
