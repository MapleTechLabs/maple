import { Effect, Queue, Stream } from "effect"
import { Mount } from "foldkit"
import {
	attachMinimap,
	type MinimapEvent,
} from "../../../../native/pages/investigations/conversation/turn-minimap-mount"
import { MinimapMessage } from "./turn-minimap"

const toMessage = (event: MinimapEvent): MinimapMessage => {
	switch (event._tag) {
		case "MeasuredMinimapRail":
			return MinimapMessage.MeasuredMinimapRail({ width: event.width })
		case "ChangedVisibleRows":
			return MinimapMessage.ChangedVisibleRows({ ids: event.ids })
		case "PreviewedTurn":
			return MinimapMessage.PreviewedTurn({ index: event.index })
	}
}

/** The Foldkit mount over the rail's DOM glue, which lives with the native chat. */
export const MountTurnMinimap = Mount.defineStream("MountChatTurnMinimap", {
	messages: [
		MinimapMessage.MeasuredMinimapRail,
		MinimapMessage.ChangedVisibleRows,
		MinimapMessage.PreviewedTurn,
	],
	execute: ({ element }) =>
		Stream.callback<MinimapMessage>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() =>
					attachMinimap(element, (event) => Queue.offerUnsafe(queue, toMessage(event))),
				),
				(release) => Effect.sync(release),
			).pipe(Effect.flatMap(() => Effect.never)),
		),
})
