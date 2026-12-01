// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { labelStyles } from "../ui/label.styles"

// `Label` (Effect UI): a form label, as `../ui/label` draws it. Wrapping a checkbox, radio or
// switch, give it their `-label` id: `Label(h).id(labelIdOf(inputId)).children(...)`.

export const Label = <M>(h: Html.H<M>, options: Readonly<{ className?: string | undefined }> = {}) =>
	// A label around a disabled control dims its text like the control does.
	h.label
		.class(cn(labelStyles, "has-data-disabled:text-muted-foreground", options.className))
		.attr("data-slot", "label")
