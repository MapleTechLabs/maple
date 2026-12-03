// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	messageAvatarStyles,
	messageContentStyles,
	messageFooterStyles,
	messageGroupStyles,
	messageHeaderStyles,
	messageStyles,
} from "../ui/message.styles"

// One chat message (Effect UI): avatar, header and bubbles, as `../ui/message` draws them.
// Each part returns its builder: the caller adds the children.

const part =
	(styles: string, slot: string) =>
	<M>(h: Html.H<M>, className?: string) =>
		h.div.attrs({ "data-slot": slot, class: cn(styles, className) })

export const MessageGroup = part(messageGroupStyles, "message-group")
export const MessageAvatar = part(messageAvatarStyles, "message-avatar")
export const MessageContent = part(messageContentStyles, "message-content")
export const MessageFooter = part(messageFooterStyles, "message-footer")
export const MessageHeader = part(messageHeaderStyles, "message-header")

/** One message, aligned to the start (the other party) or the end (the reader). */
export const Message = <M>(
	h: Html.H<M>,
	options: Readonly<{ align?: "start" | "end" | undefined; className?: string | undefined }> = {},
) =>
	h.div.attrs({
		"data-slot": "message",
		"data-align": options.align ?? "start",
		class: cn(messageStyles, options.className),
	})
