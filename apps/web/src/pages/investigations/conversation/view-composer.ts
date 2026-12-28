import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Option } from "effect"
import { DotLoader } from "./view-dot-loader"
import type { ChatStatus } from "./ui-message"
import type { Html } from "effect/ui/html"
import { Alert, AlertAction, AlertDescription } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { InputGroup, InputGroupAddon, InputGroupButton } from "@maple/views/kit/InputGroup"
import { Textarea } from "@maple/views/kit/Textarea"

// The prompt input and the failure notices. The textarea's text lives
// in the host's Model.

export type ComposerOptions<M> = Readonly<{
	/** Base UI's `useId` on the textarea. */
	textareaId: string
	draft: string
	placeholder: string
	status: ChatStatus
	/** A stop control while a turn runs; `undefined` leaves the loader inert. */
	onStop: M | undefined
	isDisabled: boolean
	/** Why this draft cannot be sent, under the input; the send button waits while it is there. */
	problem?: string | undefined
	onInput: (text: string) => M
	onSubmit: M
}>

const STOP_LAYER = cn(
	"col-start-1 row-start-1 transition-[opacity,scale] duration-[160ms]",
	"ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
)

/** The send button, a stop button while a turn runs. */
const submitButton = <M>(h: Html.H<M>, options: ComposerOptions<M>) => {
	const isGenerating = options.status === "submitted" || options.status === "streaming"
	const canStop = isGenerating && options.onStop !== undefined
	const glyph = canStop
		? h.span.class("grid place-items-center").children(
				DotLoader(h, {
					color: "var(--primary-foreground)",
					className: cn(
						STOP_LAYER,
						"group-hover/submit:scale-[0.92] group-hover/submit:opacity-0",
						"group-focus-visible/submit:scale-[0.92] group-focus-visible/submit:opacity-0",
					),
				}),
				Icon(h, "SquareIcon", {
					className: cn(
						STOP_LAYER,
						"size-3.5 scale-[0.92] opacity-0",
						"group-hover/submit:scale-100 group-hover/submit:opacity-100",
						"group-focus-visible/submit:scale-100 group-focus-visible/submit:opacity-100",
					),
				}),
			)
		: isGenerating
			? DotLoader(h, { color: "var(--primary-foreground)" })
			: options.status === "error"
				? Icon(h, "XmarkIcon", { className: "size-4" })
				: Icon(h, "ArrowUpIcon", { className: "size-4" })
	return InputGroupButton(
		h,
		{
			size: "icon-sm",
			variant: "default",
			type: canStop ? "button" : "submit",
			className: "group/submit",
			isDisabled: options.isDisabled || (!canStop && options.problem !== undefined),
		},
		[glyph],
	)
		.attr("aria-label", canStop ? "Stop generating" : isGenerating ? "Sending" : "Submit")
		.on("click", () => (canStop && options.onStop !== undefined ? options.onStop : undefined))
}

export const Composer = <M>(h: Html.H<M>, options: ComposerOptions<M>) =>
	h.form
		.class("w-full")
		.on("submit", options.onSubmit)
		.children(
			InputGroup(h, { className: "overflow-hidden" }).children(
				Textarea(h, {
					id: options.textareaId,
					isUnstyled: true,
					// On the textarea, not its frame: a pasted log scrolls inside the box.
					controlClassName: "field-sizing-content max-h-48 min-h-16 font-prose",
				})
					.attrs({ name: "message", placeholder: options.placeholder })
					.value(options.draft)
					.on("input", ({ value }) => options.onInput(value))
					.on(
						"keydown",
						// Enter that confirms an input method's text is not a send.
						({ key, shift, composing }) =>
							Option.getOrUndefined(
								key === "Enter" && !shift && !composing && !options.isDisabled
									? Option.some(options.onSubmit)
									: Option.none(),
							),
						{ preventDefault: true },
					),
				InputGroupAddon(h, { align: "block-end", className: "justify-end gap-2" }).children(
					options.problem !== undefined &&
						h.span
							.attrs({ role: "status" })
							.class(cn("min-w-0 flex-1 text-xs", TONE_TEXT.crit))
							.children(options.problem),
					submitButton(h, options),
				),
			),
		)

/** What failed or stopped short, and one way to go on. */
export const FailureNotice = <M>(
	h: Html.H<M>,
	options: Readonly<{
		text: ReadonlyArray<string>
		/** Left out for a viewer who cannot act on it. */
		action?: Readonly<{ label: string; onClick: M }> | undefined
		truncateTitle?: string
		tone?: "crit" | "warn"
	}>,
) =>
	Alert(h, { variant: options.tone ?? "crit", size: "sm", className: "mb-3 text-sm" }).children(
		AlertDescription(h, cn("min-w-0", TONE_TEXT[options.tone ?? "crit"]))
			.attr("title", options.truncateTitle)
			.children(
				options.truncateTitle === undefined
					? options.text
					: [h.span.class("line-clamp-2 [overflow-wrap:anywhere]").children(options.text)],
			),
		options.action === undefined
			? null
			: AlertAction(h).children(
					Button(h, { size: "sm", variant: "outline" }, [options.action.label]).on(
						"click",
						options.action.onClick,
					),
				),
	)
