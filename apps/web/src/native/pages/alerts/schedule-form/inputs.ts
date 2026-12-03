// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The schedule form's inputs: a labelled text input, a field label and a field's error. */
import type { Html } from "@effect/ui/html"
import { FieldErrorText } from "@maple/views/kit/Field"
import { Input } from "@maple/views/kit/Input"
import { Label } from "@maple/views/kit/Label"
import { VStack } from "@maple/views/kit/Stack"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Option } from "effect"
import type { ScheduleFormMessage as Msg } from "./messages"

type H = Html.H<Msg>

/** A field's error once a save was tried. */
export const Shown = (h: H, isShowingErrors: boolean, error: Option.Option<string>) =>
	isShowingErrors &&
	Option.match(error, {
		onNone: () => null,
		onSome: (text) => FieldErrorText(h).attr("role", "alert").children(text),
	})

export const FieldLabel = (h: H, id: string, text: string) =>
	Label(h, { className: typographyClass({ size: "xs", tone: "muted" }) })
		.attr("for", id)
		.children(text)

export const TextInput = (
	h: H,
	options: Readonly<{
		id: string
		label: string
		value: string
		type?: string
		placeholder?: string
		className?: string
		/** The section's title already names it: the label is for screen readers. */
		isLabelHidden?: boolean
		onInput: (value: string) => Msg
	}>,
) =>
	VStack(h, { gap: "1.5", className: options.className }).children(
		options.isLabelHidden === true
			? Label(h, { className: "sr-only" }).attr("for", options.id).children(options.label)
			: FieldLabel(h, options.id, options.label),
		Input(h, { id: options.id, type: options.type })
			.attrs({ autocomplete: "off", placeholder: options.placeholder })
			.value(options.value)
			.on("input", ({ value }) => options.onInput(value)),
	)
