// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** One of the editor's selects: its value is always the state's, and a pick is `PickedSelect` by id. */
import type { View } from "@effect/ui"
import { Select, type SelectEntry, type SelectOption, SelectView } from "@maple/views/kit/Select"
import { Array as Arr } from "effect"
import type { EditorH, EditorR } from "./editor"
import { WidgetEditorMessage as Msg } from "./messages"

type Content = View.Content<Msg, EditorR>

export type EditorSelectOptions = Readonly<{
	size?: "sm" | "default" | undefined
	className?: string | undefined
	ariaLabel?: string | undefined
	renderValue?: ((value: string) => View.Children<Msg, never>) | undefined
	renderItem?: ((option: SelectOption) => View.Children<Msg, never>) | undefined
	/** Where a pick goes; `PickedSelect` by id unless given. */
	onPick?: ((value: string) => Msg) | undefined
	/** Places the trigger and its siblings (hidden input, portal) in the caller's layout. */
	toView: (parts: ReadonlyArray<Content>) => Content
}>

export const editorSelect = (
	h: EditorH,
	id: string,
	value: string,
	options: ReadonlyArray<Readonly<{ value: string; label: string }>>,
	inputs: EditorSelectOptions,
) => {
	const entries: ReadonlyArray<SelectEntry> = Arr.map(options, (item) => ({ _tag: "Item" as const, item }))
	return Select(h, {
		key: `widget-editor-select-${id}`,
		props: { id, value, entries },
		onEmit: {
			ChangedValue: ({ value: picked }) =>
				inputs.onPick === undefined ? Msg.PickedSelect({ id, value: picked }) : inputs.onPick(picked),
		},
		view: (select) =>
			inputs.toView(
				SelectView(h, select, {
					entries,
					size: inputs.size,
					className: inputs.className,
					ariaLabel: inputs.ariaLabel,
					renderValue: inputs.renderValue,
					renderItem: inputs.renderItem,
				}),
			),
	})
}
