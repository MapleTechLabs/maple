// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack } from "@maple/views/kit/Stack"

/** A menu's loading row: the announced spinner and what is loading (" Loading namespaces…"). */
export const MenuLoadingRow = <M>(h: Html.H<M>, label: string) =>
	HStack(h, {
		gap: "1.5",
		align: "center",
		className: "px-2 py-1.5 text-xs text-muted-foreground",
	}).children(Spinner(h, "size-3.5", undefined, true), label)

/** A menu label's account row: the avatar beside the name and email, as the user menu heads with it. */
export const MenuAccountRow = <M, R = never>(
	h: Html.H<M>,
	avatar: View.Content<M, R>,
	identity: View.Content<M, R>,
) => HStack(h, { gap: "2", align: "center", className: "py-1 text-left text-sm" }).children(avatar, identity)
