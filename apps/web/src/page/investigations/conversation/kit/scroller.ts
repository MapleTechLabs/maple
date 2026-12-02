import { Effect, Schema } from "effect"
import { Mount } from "foldkit"
import { defineMessageUnion } from "foldkit/message"
import { attachJump, attachScroller } from "../../../../native/pages/investigations/conversation/scroller"

// The Foldkit mounts over the scroller's DOM glue, which lives with the native chat.

export const ScrollerMessage = defineMessageUnion({ CompletedMountScroller: {} })
export const CompletedMountScroller = ScrollerMessage.CompletedMountScroller

/** On the `message-scroller` root; `focusMessageId` is a `?m=` permalink to open on. */
export const MountMessageScroller = Mount.define("MountChatMessageScroller", {
	args: { focusMessageId: Schema.NullOr(Schema.String) },
	messages: [CompletedMountScroller],
	execute: ({ element, focusMessageId }) =>
		Effect.as(
			Effect.acquireRelease(
				Effect.sync(() => attachScroller(element, focusMessageId)),
				(release) => Effect.sync(release),
			),
			CompletedMountScroller(),
		),
})

export const CompletedMountJump = defineMessageUnion({ CompletedMountJump: {} }).CompletedMountJump

/** On the jump button: hidden while the message is in view; a press brings it up. */
export const MountJumpToMessage = Mount.define("MountChatJumpToMessage", {
	args: { messageId: Schema.String },
	messages: [CompletedMountJump],
	execute: ({ element, messageId }) =>
		Effect.as(
			Effect.acquireRelease(
				Effect.sync(() => attachJump(element, messageId)),
				(release) => Effect.sync(release),
			),
			CompletedMountJump(),
		),
})
