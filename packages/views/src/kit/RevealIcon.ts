import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Icon, type IconName } from "./Icon"

// `RevealIcon` (Effect UI): a muted trailing icon (an external-link or "go" arrow) that settles into
// place when its `group` row is hovered or keyboard-focused, as `../ui/reveal-icon` draws it.

export const RevealIcon = <M>(
	h: Html.H<M>,
	name: IconName,
	options: Readonly<{ size?: number | undefined; className?: string | undefined }> = {},
) =>
	Icon(h, name, {
		size: options.size ?? 14,
		className: cn(
			"shrink-0 -translate-x-0.5 text-muted-foreground opacity-0 transition-[opacity,translate] duration-150 ease-out motion-reduce:translate-x-0 motion-reduce:transition-none group-hover:translate-x-0 group-hover:opacity-100 group-active:translate-x-0 group-active:opacity-100 group-focus-visible:translate-x-0 group-focus-visible:opacity-100",
			options.className,
		),
	})
