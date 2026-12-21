import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
// `BareInput` (Effect UI): a text input with no box of its own, for a field whose box is drawn
// around it (a tag editor's draft beside its chips), as `../ui/bare-input`.

const BARE_INPUT_BASE =
	"min-w-0 bg-transparent text-base outline-none placeholder:text-foreground-subtle sm:text-ui"

export const BareInput = <M>(
	h: Html.H<M>,
	options: Readonly<{ id?: string | undefined; className?: string | undefined }> = {},
) =>
	h.input.attrs({
		id: options.id,
		class: cn(BARE_INPUT_BASE, options.className),
		"data-slot": "bare-input",
	})
