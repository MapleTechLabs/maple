// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** One list column's row (field, header, unit, alignment, remove); the grip drags or moves by arrow key. */
import { Mount } from "@effect/ui"
import { WIDGET_UNITS } from "@maple/domain/http"
import { DragGrip } from "@maple/views/kit/DragGrip"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Input } from "@maple/views/kit/Input"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack } from "@maple/views/kit/Stack"
import { Array as Arr, Effect, Queue, Stream, String as Str } from "effect"
import type { ListColumn } from "../../../../page/dashboards/widget/editor-state"
import { ProductEdit } from "../../../../page/dashboards/widget/product-edit"
import { listAlignSelectId, listUnitSelectId } from "../../../../page/dashboards/widget/product-selects"
import type { EditorH } from "./editor"
import { GRIP_ATTRIBUTE, ROW_ATTRIBUTE, startListColumnDrag } from "./list-column-drag"
import { WidgetEditorMessage as Msg } from "./messages"
import { editorSelect } from "./view-select"

const product = (edit: ProductEdit): Msg => Msg.ChangedProduct({ edit })

/** On the column list: grip drags become reorders, each slot crossed its own move. */
export const MountListColumnDrag = Mount.makeStream(
	"widgetEditor/ListColumnDrag",
	{},
	(element: HTMLElement) =>
		Stream.callback<Msg>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					const onDown = (event: Event) => {
						if (event instanceof PointerEvent)
							startListColumnDrag(element, event, (index, delta) =>
								Queue.offerUnsafe(
									queue,
									product(ProductEdit.MovedListColumn({ index, delta })),
								),
							)
					}
					element.addEventListener("pointerdown", onDown)
					return () => element.removeEventListener("pointerdown", onDown)
				}),
				(remove) => Effect.sync(remove),
			).pipe(Effect.flatMap(() => Effect.never)),
		),
)

const UNIT_OPTIONS = Arr.map(WIDGET_UNITS, (unit) => ({ value: unit.token, label: unit.label }))
const ALIGN_OPTIONS = [
	{ value: "left", label: "Left" },
	{ value: "center", label: "Center" },
	{ value: "right", label: "Right" },
]

const suggestionList = (h: EditorH, column: ListColumn, index: number, fields: ReadonlyArray<string>) =>
	h.div
		.class(
			"absolute top-full left-0 z-50 mt-1 w-full max-h-48 overflow-auto rounded-lg border bg-popover shadow-popup",
		)
		.children(
			...Arr.map(
				Arr.filter(
					fields,
					(field) =>
						!column.field || Str.includes(Str.toLowerCase(column.field))(Str.toLowerCase(field)),
				).slice(0, 20),
				(field) =>
					Pressable(h, {
						className:
							"w-full px-2 py-1 text-left text-xs hover:bg-surface-sunken active:bg-surface-sunken truncate",
					})
						.on("mousedown", product(ProductEdit.PickedListField({ index, field })))
						.children(field),
			),
		)

export const listColumnRow = (
	h: EditorH,
	column: ListColumn,
	index: number,
	suggestions: ReadonlyArray<string> | null,
) =>
	HStack(h, { gap: "2", align: "center", className: "relative rounded-md bg-background py-1" })
		.attr(`data-${ROW_ATTRIBUTE}`, "")
		.children(
			DragGrip(h, {
				label: `Reorder ${column.header || column.field || `column ${index + 1}`}`,
				onMove: (delta) => product(ProductEdit.MovedListColumn({ index, delta })),
			}).attr(`data-${GRIP_ATTRIBUTE}`, ""),
			h.div.class("relative flex-1").children(
				Input(h, { id: `widget-list-field-${index}`, className: "text-xs h-8" })
					.attr("placeholder", "Field path")
					.value(column.field)
					.on("input", ({ value }) =>
						product(ProductEdit.ChangedListColumnText({ index, field: "field", value })),
					)
					.on("focus", Msg.FocusedListField({ index }))
					.on("blur", Msg.BlurredListField()),
				suggestions !== null && suggestionList(h, column, index, suggestions),
			),
			Input(h, { id: `widget-list-header-${index}`, className: "text-xs h-8 w-28" })
				.attr("placeholder", "Header")
				.value(column.header)
				.on("input", ({ value }) =>
					product(ProductEdit.ChangedListColumnText({ index, field: "header", value })),
				),
			editorSelect(h, listUnitSelectId(index), column.unit ?? "none", UNIT_OPTIONS, {
				size: "sm",
				className: "w-24",
				toView: (parts) => h.div.class("contents").children(...parts),
			}),
			editorSelect(h, listAlignSelectId(index), column.align ?? "left", ALIGN_OPTIONS, {
				size: "sm",
				className: "w-20",
				toView: (parts) => h.div.class("contents").children(...parts),
			}),
			IconButton(h, { variant: "destructive-ghost", size: "icon", label: "Remove column" }, [
				Icon(h, "XmarkIcon"),
			]).on("click", product(ProductEdit.RemovedListColumn({ index }))),
		)
