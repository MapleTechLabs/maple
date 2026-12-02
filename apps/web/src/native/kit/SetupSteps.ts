// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { Spinner } from "@maple/views/kit/Spinner"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import type { SetupStepState } from "../../page/kit/setup-steps"

// Setup as plain steps (Effect UI), as `page/kit/setup-steps`: a short heading per thing to do, a line
// of detail, then its snippets and notes. A flow that tracks progress marks each step's state.

type Children<M> = ReadonlyArray<View.Content<M> | string>

/** The steps of one setup, in order: give every step a `state`, or none. */
export const SetupSteps = <M>(
	h: Html.H<M>,
	options: Readonly<{ isTracked?: boolean | undefined; className?: string | undefined }> = {},
) => h.ol.class(cn("flex min-w-0 flex-col", options.isTracked === true ? "" : "gap-5", options.className))

const Marker = <M>(h: Html.H<M>, state: SetupStepState) =>
	state === "done"
		? Icon(h, "CircleCheckIcon", { size: 20, className: "shrink-0 text-severity-info" })
		: state === "waiting"
			? Spinner(h, "size-5 shrink-0 p-0.5 text-muted-foreground")
			: h.span
					.attrs({
						"aria-hidden": "true",
						class: cn(
							"flex size-5 shrink-0 items-center justify-center rounded-full border",
							state === "current" ? "border-border-strong" : "border-border",
						),
					})
					.children(
						h.span.class(
							cn(
								"size-1.5 rounded-full",
								state === "current" ? "bg-foreground" : "bg-transparent",
							),
						),
					)

/** One thing to do in a `SetupSteps` list: its heading, a hint, then what it needs. */
export const SetupStep = <M>(
	h: Html.H<M>,
	options: Readonly<{
		title: Children<M>
		hint?: Children<M> | undefined
		state?: SetupStepState | undefined
	}>,
	children: ReadonlyArray<View.Content<M>>,
) => {
	const body = VStack(h, { gap: "2", shrink: true, grow: true, className: "min-w-0" }).children(
		VStack(h, { gap: "0.5" }).children(
			Heading(h, {
				level: 3,
				variant: "subsection",
				className: options.state === "pending" ? "text-muted-foreground" : undefined,
			}).children(...options.title),
			options.hint !== undefined &&
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(...options.hint),
		),
		...children,
	)
	const state = options.state
	return state === undefined
		? h.li.class("min-w-0").children(body)
		: h.li
				.class(
					cn(
						"relative flex gap-3 before:absolute before:top-6 before:bottom-1 before:left-2.5 before:w-px before:-translate-x-1/2 before:bg-border last:pb-0 last:before:hidden",
						state === "done" ? "pb-4" : "pb-6",
					),
				)
				.children(Marker(h, state), body)
}
