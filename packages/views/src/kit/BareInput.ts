// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { BARE_INPUT_BASE } from "../ui/bare-input.helpers"

// `BareInput` (Effect UI): a text input with no box of its own, for a field whose box is drawn
// around it (a tag editor's draft beside its chips), as `../ui/bare-input`.

export const BareInput = <M>(
	h: Html.H<M>,
	options: Readonly<{ id?: string | undefined; className?: string | undefined }> = {},
) =>
	h.input.attrs({
		id: options.id,
		class: cn(BARE_INPUT_BASE, options.className),
		"data-slot": "bare-input",
	})
