// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"

// A provider's configure dialog pieces (Effect UI), as the GCP and Vercel configure dialogs draw them.

/** A configure dialog's title mark: the provider's icon on a small raised plate, before the title. */
export const DialogTitleMark = <M>(h: Html.H<M>, icon: IconName) =>
	HStack(h, {
		as: "span",
		justify: "center",
		className: "size-8 shrink-0 rounded-md border bg-surface-strong",
	}).children(Icon(h, icon, { size: 16, className: "text-foreground" }))

/** The type of a group's title inside a configure dialog ("What should Vercel send?"). */
export const DIALOG_GROUP_TITLE_CLASS = "text-sm/5 font-medium"
