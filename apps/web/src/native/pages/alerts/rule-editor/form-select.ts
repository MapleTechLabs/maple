// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** One of the editor's selects, as `page/alerts/editor/view-select`: its value is always the form's. */
import type { View } from "@effect/ui"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { Array as Arr } from "effect"
import { RuleEditorMessage as Msg } from "./messages"
import type { H } from "./view-state"

export type FormSelectOptions = Readonly<{
	className?: string | undefined
	ariaLabel?: string | undefined
	labelledBy?: string | undefined
	/** The error text the trigger is described by, and marked invalid with. */
	errorId?: string | undefined
	/** The trigger's text for the value, when it is shorter than the list's label. */
	renderValue?: ((value: string) => View.Children<Msg, never>) | undefined
	toView: (parts: ReadonlyArray<View.Content<Msg>>) => View.Content<Msg>
}>

export const FormSelect = (
	h: H,
	id: string,
	value: string,
	options: ReadonlyArray<Readonly<{ value: string; label: string }>>,
	inputs: FormSelectOptions,
) => {
	const entries: ReadonlyArray<SelectEntry> = Arr.map(options, (item) => ({ _tag: "Item" as const, item }))
	return Select(h, {
		key: `alert-rule-select-${id}`,
		props: { id, value, entries },
		onEmit: { ChangedValue: ({ value: picked }) => Msg.PickedSelect({ id, value: picked }) },
		view: (select) =>
			inputs.toView(
				SelectView(h, select, {
					entries,
					className: inputs.className,
					ariaLabel: inputs.ariaLabel,
					labelledBy: inputs.labelledBy,
					describedBy: inputs.errorId,
					isInvalid: inputs.errorId === undefined ? undefined : true,
					renderValue: inputs.renderValue,
				}),
			),
	})
}
