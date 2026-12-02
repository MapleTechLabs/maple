// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr } from "effect"
import { pages } from "../../page/registry"
import type { NativePageEntry } from "./pages"

/** Every registered page as the native root mounts it. */
export const nativeEntries: ReadonlyArray<NativePageEntry> = Arr.map(pages, (page) => page.native)
