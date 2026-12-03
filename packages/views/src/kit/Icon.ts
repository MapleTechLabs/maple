// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { ICON_DEFAULT_SIZES, ICON_TREES, type IconName } from "../ui/icons.generated"
import { type IconOptions, IconTree } from "./IconTree"

// `Icon` (Effect UI): a generated Nucleo icon as an `<svg>`, drawn as `../ui/icon` draws it. It looks
// the icon up in the registry; a module that has the tree already imports `IconTree` from `./IconTree`.

export type { IconName } from "../ui/icons.generated"
export { type IconOptions, IconTree } from "./IconTree"

/** A generated icon by name. The `<svg>` builder comes back, so the caller can add attributes. */
export const Icon = <M>(h: Html.H<M>, name: IconName, options: IconOptions = {}) =>
	IconTree(h, ICON_TREES[name], name, { ...options, size: options.size ?? ICON_DEFAULT_SIZES[name] ?? 24 })

/** A row's leading icon (Effect UI), as `../ui/icon`'s `rowIcon`: 16px, muted, aligned to the first line. */
export const RowIcon = <M>(h: Html.H<M>, name: IconName) =>
	Icon(h, name, { size: 16, className: "mt-0.5 shrink-0 text-muted-foreground" })
