// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import { Html as EffectHtml } from "@effect/ui/html"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Array as Arr, Schema } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { nativeLabPage } from "../../native/lab"
import { DotLoader } from "../../native/pages/investigations/conversation/view-dot-loader"
import { StatusMarker } from "../../native/pages/investigations/conversation/view-transcript"
import { defineLab } from "../define"

// `/lab/loaders`: the chat's loader (Effect UI) on the lines it sits on.

const Model = Schema.Struct({})
type Model = typeof Model.Type

const Heading = <M>(h: EffectHtml.H<M>, text: string) =>
	Eyebrow(h, { variant: "label", as: "h2", className: "mb-2" }, [text])

/** On the text's middle, with the same gap either side (the margins stand in for the spaces). */
const InlineLoader = <M>(h: EffectHtml.H<M>) =>
	DotLoader(h, { className: "mx-1.5 align-middle -translate-y-px" })

const Loaders = EffectHtml.component({
	name: "LoadersLab",
	model: Schema.Struct({}),
	message: UiSchema.TaggedEnum({ Noop: {} }),
}).make({
	init: () => ({}),
	update: { Noop: ($) => $.model },
	view: (h) =>
		h.div.class("mx-auto flex max-w-3xl flex-col gap-10 p-8").children(
			h.header
				.class("flex flex-col gap-1")
				.children(
					h.h1.class("font-semibold text-lg").children("Chat loader"),
					h.p
						.class("text-muted-foreground text-sm")
						.children(
							"One dot-matrix animation, one 14px box, everywhere the chat reports work in flight.",
						),
				),
			h.section.class("flex flex-col gap-1").children(
				Heading(h, "The tool row: running, then settled"),
				Arr.map(["Searching traces", "Reading spans", "Grouping by service"], (line) =>
					h.div
						.key(line)
						.class("flex items-center gap-2 py-0.5 text-xs")
						.children(
							h.span
								.class("flex size-5 shrink-0 items-center justify-center")
								.children(DotLoader(h)),
							h.span
								.class("min-w-0 flex-1 truncate font-medium text-foreground")
								.children(line),
						),
				),
			),
			h.section
				.class("flex flex-col gap-1")
				.children(
					Heading(h, "The sidebar tab"),
					h.div
						.class("flex items-center gap-2 py-0.5 text-sm")
						.children(
							DotLoader(h, { color: "var(--primary)", label: "Working" }),
							h.span
								.class("min-w-0 flex-1 truncate")
								.children("Investigating checkout latency"),
						),
				),
			h.section.class("flex flex-col gap-1").children(Heading(h, "The thinking row"), StatusMarker(h)),
			h.section
				.class("flex flex-col gap-2")
				.children(
					Heading(h, "In running prose"),
					h.p
						.class("text-sm leading-relaxed")
						.children(
							"The checkout path is still degraded",
							InlineLoader(h),
							"and the paywall worker is the one dragging it down",
							InlineLoader(h),
							"so I am pulling the last hour of spans",
							InlineLoader(h),
							"before saying anything firmer.",
						),
				),
		),
})

const loaders = nativeLabPage("loaders", Loaders, {})

export const lab = defineLab("Chat loaders", {
	Model,
	init: () => ({ model: {} }),
	update: (model: Model, _message: never) => ({ model }),
	view: (_model: Model, h: HtmlBuilder<never>): Html => loaders(h),
})
