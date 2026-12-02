import { Effect, Queue, Schema, Stream } from "effect"
import { Mount } from "foldkit"
import { Message } from "../xyflow/canvas"
import { FlowGestures, MountMessage, attachFlowCanvas } from "../xyflow/attach"

// The Foldkit Mount, for the Foldkit trace flow view the labs still draw; native code issues `kit/flow/FlowCanvas`. Goes with them.

/**
 * The imperative half of `<ReactFlow>` on `.react-flow__renderer`: d3-zoom gestures, pane size and
 * node measurement. Everything it learns returns as canvas Messages; the view renders the camera.
 */
export const AttachFlowCanvas = /* @__PURE__ */ Mount.defineStream("AttachFlowCanvas", {
	args: { minZoom: Schema.Number, maxZoom: Schema.Number, gestures: FlowGestures },
	messages: [
		Message.ChangedViewport,
		Message.ResizedPane,
		Message.MeasuredNodes,
		Message.DraggedNode,
		Message.EndedNodeDrag,
		Message.EndedViewportMove,
	],
	execute: ({ element, minZoom, maxZoom, gestures }) =>
		Stream.callback<MountMessage>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() =>
					element instanceof HTMLElement
						? attachFlowCanvas(element, { minZoom, maxZoom, gestures }, (message) =>
								Queue.offerUnsafe(queue, message),
							)
						: () => {},
				),
				(release) => Effect.sync(release),
			).pipe(Effect.flatMap(() => Effect.never)),
		),
})
