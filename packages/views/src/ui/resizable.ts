import { cn } from "@maple/ui/lib/utils"
import {
	resizableHandleGripStyles,
	resizableHandleStyles,
	resizablePanelGroupStyles,
	resizablePanelStyles,
} from "./resizable.styles"
import { Array, Option } from "effect"
import { Mount, Submodel } from "foldkit"
import type { Html } from "foldkit/html"
import { Orientation, Message, Model, resizeDrags, panelId, handleId, HANDLE_KEYS } from "./resizable.helpers"
export {
	update,
	Orientation,
	resize,
	Message,
	Model,
	Drag,
	resizeDrags,
	type DragMessage,
	panelId,
	init,
	handleId,
	HANDLE_KEYS,
} from "./resizable.helpers"

/** `resizeDrags` on the group element. */
export const MountResizeGroup = /* @__PURE__ */ Mount.defineStream("MountResizeGroup", {
	args: { orientation: Orientation },
	messages: [Message.StartedDrag, Message.Dragged, Message.EndedDrag],
	execute: ({ element, orientation }) => resizeDrags(element, orientation),
})

export type ViewInputs = Readonly<{
	/** Each panel's content, in order (a callback, so a panel can hold a nested group); `layout` holds the sizes. */
	toPanels: () => ReadonlyArray<ReadonlyArray<Html>>
	/** `<ResizableHandle withHandle>` for the handle after each panel but the last. */
	withHandle: ReadonlyArray<boolean>
	className?: string
}>

export const view = /* @__PURE__ */ Submodel.defineView<Model, Message, ViewInputs>((model, inputs, h) => {
	const panels = inputs.toPanels()
	const isHorizontal = model.orientation === "horizontal"
	const touchAction = isHorizontal ? "pan-y" : "pan-x"
	const panel = (content: ReadonlyArray<Html>, index: number): Html =>
		h.div(
			[
				h.DataAttribute("panel", "true"),
				h.DataAttribute("slot", "resizable-panel"),
				h.DataAttribute("testid", panelId(model.id, index)),
				h.Id(panelId(model.id, index)),
				h.Style({
					minHeight: "0px",
					maxHeight: "100%",
					height: "auto",
					minWidth: "0px",
					maxWidth: "100%",
					width: "auto",
					border: "0px",
					padding: "0px",
					margin: "0px",
					display: "flex",
					flex: `${model.layout[index] ?? 1} 1 0px`,
					overflow: "visible",
				}),
			],
			[
				h.div(
					[
						h.Class(cn(resizablePanelStyles)),
						h.Style({
							maxHeight: "100%",
							maxWidth: "100%",
							flexGrow: "1",
							overflow: "auto",
							touchAction,
						}),
					],
					content,
				),
			],
		)
	const handle = (index: number): Html =>
		h.div(
			[
				h.AriaControls(panelId(model.id, index)),
				h.AriaOrientation(isHorizontal ? "vertical" : "horizontal"),
				h.Attribute("aria-valuemax", "100"),
				h.Attribute("aria-valuemin", "0"),
				h.Attribute("aria-valuenow", String(Math.round(model.layout[index] ?? 0))),
				h.Class(cn(resizableHandleStyles)),
				h.DataAttribute(
					"separator",
					model.drag?.handleIndex === index
						? "active"
						: model.focusedHandle === index
							? "focus"
							: "inactive",
				),
				h.DataAttribute("slot", "resizable-handle"),
				h.DataAttribute("testid", handleId(model.id, index)),
				h.Id(handleId(model.id, index)),
				h.Role("separator"),
				h.Style({ flex: "0 0 auto", touchAction: "none" }),
				h.Tabindex(0),
				h.OnFocus(Message.FocusedHandle({ handleIndex: index })),
				h.OnBlur(Message.BlurredHandle()),
				h.OnKeyDownPreventDefault((key) =>
					HANDLE_KEYS.has(key)
						? Option.some(Message.PressedHandleKey({ handleIndex: index, key }))
						: Option.none(),
				),
			],
			(inputs.withHandle[index] ?? false) ? [h.div([h.Class(resizableHandleGripStyles)])] : [],
		)
	return h.div(
		[
			h.Class(cn(resizablePanelGroupStyles, inputs.className)),
			h.DataAttribute("group", "true"),
			h.DataAttribute("slot", "resizable-panel-group"),
			h.DataAttribute("testid", model.id),
			h.Id(model.id),
			h.Style({
				height: "100%",
				width: "100%",
				overflow: "hidden",
				display: "flex",
				flexFlow: isHorizontal ? "row" : "column",
				touchAction,
			}),
			h.OnMount(MountResizeGroup({ orientation: model.orientation })),
		],
		Array.flatMap(panels, (content, index) =>
			index === panels.length - 1 ? [panel(content, index)] : [panel(content, index), handle(index)],
		),
	)
})
