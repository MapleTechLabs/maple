// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Muted buttons that sit inside text: a dotted "details" link and a monospace token chip. */
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"

/** A muted link-look button with a dotted underline, the trigger of a tooltip that says more. */
export const DottedLinkButton = <M>(h: Html.H<M>, label: string) =>
	Button(
		h,
		{
			variant: "link",
			size: "xs",
			className:
				"text-muted-foreground underline decoration-dotted hover:text-foreground active:text-foreground",
		},
		[label],
	)

/** A token that inserts itself (a template variable): a small monospace outline chip in muted ink. */
export const TokenButton = <M>(h: Html.H<M>, token: string) =>
	Button(
		h,
		{
			variant: "outline",
			size: "2xs",
			mono: true,
			className: "text-muted-foreground hover:text-foreground active:text-foreground",
		},
		[token],
	)

/** A SQL macro chip: a sunken monospace pill that inserts the macro at the caret. */
export const MacroChipButton = <M>(h: Html.H<M>, token: string) =>
	Button(
		h,
		{
			variant: "ghost",
			size: "xs",
			className:
				"h-auto rounded-sm bg-surface-sunken px-2 py-0.5 font-mono text-2xs text-muted-foreground hover:bg-surface-strong active:bg-surface-strong hover:text-foreground active:text-foreground sm:h-auto sm:text-2xs",
		},
		[token],
	)
