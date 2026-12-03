// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"

// A row's short id as its own link (Effect UI), above the row's stretched `RowLink`, as the
// Foldkit traces table drew its trace id: mono, primary, underlined.

const ROW_ID_LINK_CLASS =
	"relative z-10 font-mono text-xs text-primary underline decoration-primary-a3 underline-offset-2 hover:decoration-primary active:decoration-primary"

/** The id link; the caller adds the short id as its child. */
export const RowIdLink = <M>(h: Html.H<M>, href: string) => h.a.attrs({ class: ROW_ID_LINK_CLASS, href })
