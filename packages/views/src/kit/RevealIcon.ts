// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Icon, type IconName } from "./Icon"

// `RevealIcon` (Effect UI): a muted trailing icon (an external-link or "go" arrow) hidden until its
// `group` row is hovered or keyboard-focused, as `../ui/reveal-icon` draws it.

export const RevealIcon = <M>(
	h: Html.H<M>,
	name: IconName,
	options: Readonly<{ size?: number | undefined; className?: string | undefined }> = {},
) =>
	Icon(h, name, {
		size: options.size ?? 14,
		className: cn(
			"shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100",
			options.className,
		),
	})
