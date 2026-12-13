// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import { Mount } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr } from "effect"
import {
	HANDLE_KEYS,
	handleId,
	Message,
	type Model,
	Orientation,
	panelId,
	resizeDrags,
} from "./resizable.helpers"
import {
	resizableHandleGripStyles,
	resizableHandleStyles,
	resizablePanelGroupStyles,
	resizablePanelStyles,
} from "./resizable.styles"
import { styleText } from "./style-text"

// `Resizable` (Effect UI): panels split by drag handles, sizes in percent of the group, as
// `../ui/resizable` draws them. The owner keeps the group's `Model` (`init`) and folds each
// `Message` with `update`: a drag moves the boundary by the dragged percent, arrows by 5.

export { init, Message, Model, panelId, resize, update } from "./resizable.helpers"

/** Pointer drags on the group's own handles, reported as `StartedDrag`, `Dragged` and `EndedDrag`. */
export const TrackResizeDrag = Mount.makeStream(
	"TrackResizeDrag",
	{ args: { orientation: Orientation } },
	(element: HTMLElement, { orientation }) => resizeDrags(element, orientation),
)

export type ResizableConfig<M> = Readonly<{
	model: Model
	onMessage: (message: Message) => M
	/** `<ResizableHandle withHandle>` for the handle after each panel but the last. */
	withHandle: ReadonlyArray<boolean>
	className?: string | undefined
}>

/** The group: each panel's content in order (`model.layout` holds the sizes), a handle between each two. */
export const Resizable = <M, R = never>(
	h: Html.H<M>,
	config: ResizableConfig<M>,
	panels: ReadonlyArray<ReadonlyArray<View.Content<M, R> | string>>,
) => {
	const { model } = config
	const isHorizontal = model.orientation === "horizontal"
	const touchAction = isHorizontal ? "pan-y" : "pan-x"
	const panel = (content: ReadonlyArray<View.Content<M, R> | string>, index: number) =>
		h.div
			.attrs({
				"data-panel": "true",
				"data-slot": "resizable-panel",
				"data-testid": panelId(model.id, index),
				id: panelId(model.id, index),
				style: styleText({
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
			})
			.children(
				h.div
					.attrs({
						class: cn(resizablePanelStyles),
						style: styleText({
							maxHeight: "100%",
							maxWidth: "100%",
							flexGrow: "1",
							overflow: "auto",
							touchAction,
						}),
					})
					.children(content),
			)
	const handle = (index: number) =>
		h.div
			.attrs({
				"aria-controls": panelId(model.id, index),
				"aria-orientation": isHorizontal ? "vertical" : "horizontal",
				"aria-valuemax": "100",
				"aria-valuemin": "0",
				"aria-valuenow": String(Num.round(model.layout[index] ?? 0, 0)),
				class: cn(resizableHandleStyles),
				"data-separator":
					model.drag?.handleIndex === index
						? "active"
						: model.focusedHandle === index
							? "focus"
							: "inactive",
				"data-slot": "resizable-handle",
				"data-testid": handleId(model.id, index),
				id: handleId(model.id, index),
				role: "separator",
				style: styleText({ flex: "0 0 auto", touchAction: "none" }),
				tabindex: "0",
			})
			.on("focus", config.onMessage(Message.FocusedHandle({ handleIndex: index })))
			.on("blur", config.onMessage(Message.BlurredHandle()))
			.on(
				"keydown",
				({ key }) =>
					HANDLE_KEYS.has(key)
						? config.onMessage(Message.PressedHandleKey({ handleIndex: index, key }))
						: undefined,
				{ preventDefault: true },
			)
			.children((config.withHandle[index] ?? false) && h.div.class(resizableHandleGripStyles))
	return h.div
		.attrs({
			class: cn(resizablePanelGroupStyles, config.className),
			"data-group": "true",
			"data-slot": "resizable-panel-group",
			"data-testid": model.id,
			id: model.id,
			style: styleText({
				height: "100%",
				width: "100%",
				overflow: "hidden",
				display: "flex",
				flexFlow: isHorizontal ? "row" : "column",
				touchAction,
			}),
		})
		.onMount(TrackResizeDrag({ orientation: model.orientation }).pipe(Mount.map(config.onMessage)))
		.children(
			Arr.flatMap(panels, (content, index) =>
				index === Num.decrement(panels.length)
					? [panel(content, index)]
					: [panel(content, index), handle(index)],
			),
		)
}
