// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { Popover, PopoverPortal, PopoverWithTrigger } from "@maple/views/kit/Popover"
import { HStack } from "@maple/views/kit/Stack"

// A failed tile's "Details" (Effect UI), as `page/dashboards/kit/error-details`: the card clamps the
// message to two lines; the full SQL or ClickHouse message lives here, with a copy button.

export type ErrorDetailsOptions<M> = Readonly<{
	id: string
	message: string
	open: boolean
	onOpenChange: (open: boolean) => M
}>

export const ErrorDetails = <M>(h: Html.H<M>, options: ErrorDetailsOptions<M>) =>
	Popover(h, {
		key: options.id,
		props: { id: options.id, open: options.open },
		onEmit: {
			RequestedOpen: () => options.onOpenChange(true),
			RequestedClose: () => options.onOpenChange(false),
		},
		view: (popover) =>
			h.div.class("contents").children(
				...PopoverWithTrigger(
					h,
					popover,
					popover.trigger(Button(h, { variant: "ghost", size: "2xs" }, ["Details"])),
					PopoverPortal(h, popover, { className: "w-96 max-w-[calc(100vw-2rem)]" }).children(
						HStack(h, { gap: "2", align: "start" }).children(
							h.pre
								.class(
									"max-h-60 min-w-0 flex-1 overflow-auto whitespace-pre-wrap break-words font-mono text-xs",
								)
								.children(options.message),
							CopyButton(h, {
								key: `${options.id}-copy`,
								props: {
									value: options.message,
									label: "Error message",
									className: "shrink-0",
								},
							}),
						),
					),
				),
			),
	})
