// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Array as Arr } from "effect"
import { Button } from "../Button"
import { Kbd } from "../Display"
import { Pressable } from "../Pressable"
import { ServiceLabel } from "../ServiceLabel"
import { HStack } from "../Stack"
import { StatusDot } from "../StatusDot"
import { TextLinkButton } from "../TextLink"
import { Typography } from "../Typography"

// The Timeline's footer (key hints and the service legend) and its shortcuts sheet (Effect UI),
// as `../../traces/timeline/view-footer`.

const HINT_KBD = "h-4 font-mono text-4xs"

const Hint = <M>(h: Html.H<M>, keys: string, label: string) =>
	h.span.children(Kbd(h, HINT_KBD).children(keys), ` ${label}`)

export const TimelineFooter = <M>(h: Html.H<M>, services: ReadonlyArray<string>, onShortcuts: M) =>
	HStack(h, {
		gap: "3",
		align: "center",
		className:
			"shrink-0 border-t border-border bg-surface-sunken px-2 py-1.5 text-3xs text-muted-foreground @min-[560px]/timeline:px-3",
	}).children(
		h.div
			.class("hidden shrink-0 items-center gap-3 text-foreground-subtle @min-[560px]/timeline:flex")
			.children(
				Hint(h, "Drag", "zoom"),
				Hint(h, "W A S D", "navigate"),
				Hint(h, "/", "search"),
				TextLinkButton(h, {
					tone: "subtle",
					className: "gap-1.5 hover:no-underline active:no-underline",
				})
					.on("click", onShortcuts)
					.children(Kbd(h, HINT_KBD).children("?"), "all shortcuts"),
			),
		h.div
			.class(
				"-mx-2 flex min-w-0 flex-1 items-center gap-2.5 overflow-x-auto px-2 [mask-image:linear-gradient(to_right,black_calc(100%-12px),transparent)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden @min-[560px]/timeline:mx-0 @min-[560px]/timeline:flex-wrap @min-[560px]/timeline:justify-end @min-[560px]/timeline:overflow-x-visible @min-[560px]/timeline:px-0 @min-[560px]/timeline:[mask-image:none]",
			)
			.children(
				...Arr.map(services, (service) =>
					ServiceLabel(h, {
						serviceName: service,
						weight: "medium",
						truncate: "none",
						className: "shrink-0",
					}),
				),
				HStack(h, { gap: "1", className: "shrink-0" }).children(
					StatusDot(h, { tone: "crit", size: "lg" }),
					Typography(h, { weight: "medium" }).children("Error"),
				),
			),
	)

const SHORTCUTS: ReadonlyArray<readonly [string, string]> = [
	["W / S", "Zoom in / out at cursor (⇧ faster)"],
	["A / D", "Pan left / right (⇧ faster)"],
	["F", "Fit focused span or whole trace"],
	["E / ⇧E", "Expand / collapse one level"],
	["Drag", "Zoom to selection"],
	["⇧ Drag / middle-drag", "Pan"],
	["⌘ Scroll", "Zoom at cursor"],
	["Double-click", "Zoom to span"],
	["↑ ↓", "Move row focus"],
	["← →", "Collapse / expand span (⌥ whole subtree)"],
	["⌥ Click chevron", "Collapse / expand whole subtree"],
	["Enter / Space", "Select focused span"],
	["/", "Search · Enter next · ⇧Enter previous"],
	["Esc", "Clear search / focus · close this"],
]

export const TimelineShortcuts = <M>(h: Html.H<M>, onClose: M) =>
	HStack(h, { align: "center", justify: "center", className: "absolute inset-0 z-50" }).children(
		Pressable(h, {
			label: "Close shortcuts",
			className: "absolute inset-0 cursor-default bg-scrim backdrop-blur-sm",
		}).on("click", onClose),
		h.div
			.class(
				"relative max-h-[80%] w-[420px] max-w-[90%] overflow-y-auto rounded-2xl border border-border bg-popover p-4 shadow-popup",
			)
			.children(
				HStack(h, { align: "center", justify: "between", className: "mb-3" }).children(
					Typography(h, { size: "xs", weight: "medium" }).children("Timeline shortcuts"),
					Button(h, { variant: "link", size: "xs" }, ["Esc"]).on("click", onClose),
				),
				h.div
					.class("grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-2xs")
					.children(
						Arr.flatMap(SHORTCUTS, ([keys, description]) => [
							Kbd(h, "justify-self-start whitespace-nowrap font-mono text-3xs").children(keys),
							h.span.class("text-muted-foreground self-center").children(description),
						]),
					),
			),
	)
