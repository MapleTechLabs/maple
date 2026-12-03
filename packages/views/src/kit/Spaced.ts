// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { spacedClass, type SpacedBaseOptions } from "../ui/spaced.helpers"

// `Spaced` (Effect UI): a block whose children stack with `space-y-*` margins, as `../ui/spaced`.

export type { SpacedSpace } from "../ui/spaced.helpers"

export type SpacedOptions = SpacedBaseOptions

export const Spaced = <M>(h: Html.H<M>, options: SpacedOptions) => h.div.class(spacedClass(options))
