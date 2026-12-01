// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	messageScrollerButtonIconStyles,
	messageScrollerButtonLabelStyles,
	messageScrollerButtonStyles,
	messageScrollerContentStyles,
	messageScrollerItemStyles,
	messageScrollerStyles,
	messageScrollerViewportStyles,
} from "../ui/message-scroller.styles"
import { Button } from "./Button"
import { Icon } from "./Icon"

// `MessageScroller` (Effect UI): a chat thread's scroll frame (root, viewport, content, keyed
// items) and its "Scroll to end" button, as `../ui/message-scroller`. The host's Mount owns the
// autoscroll and shows the button.

export type MessageScrollerPartOptions = Readonly<{
	/** Keys the element, so a sibling it replaces (an empty state) never patches into it. */
	key?: string | undefined
	className?: string | undefined
}>

const part =
	(styles: string, slot: string) =>
	<M>(h: Html.H<M>, options: MessageScrollerPartOptions = {}) => {
		const element = h.div.attrs({ class: cn(styles, options.className), "data-slot": slot })
		return options.key === undefined ? element : element.key(options.key)
	}

export const MessageScroller = part(messageScrollerStyles, "message-scroller")
export const MessageScrollerViewport = part(messageScrollerViewportStyles, "message-scroller-viewport")
export const MessageScrollerContent = part(messageScrollerContentStyles, "message-scroller-content")

/** One row, keyed so the scroller sees rows added, never patched in place. */
export const MessageScrollerItem = <M>(
	h: Html.H<M>,
	key: string,
	options: Readonly<{ className?: string | undefined }> = {},
) =>
	h.div.key(key).attrs({
		class: cn(messageScrollerItemStyles, options.className),
		"data-slot": "message-scroller-item",
	})

/** "Scroll to end": inert and hidden until the host's Mount marks it `data-active="true"`. */
export const MessageScrollerButton = <M>(h: Html.H<M>) =>
	Button(
		h,
		{
			variant: "secondary",
			size: "icon-sm",
			className: messageScrollerButtonStyles,
			slot: "message-scroller-button",
		},
		[
			Icon(h, "ArrowDownIcon", { className: messageScrollerButtonIconStyles }),
			h.span.class(messageScrollerButtonLabelStyles).children("Scroll to end"),
		],
	).attrs({
		"data-active": "false",
		"data-direction": "end",
		"data-size": "icon-sm",
		"data-variant": "secondary",
		inert: "",
		tabindex: "-1",
	})
