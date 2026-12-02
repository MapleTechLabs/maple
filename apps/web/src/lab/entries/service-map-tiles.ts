// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Effect } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import { nativeLabPage } from "../../native/lab"
import { TilesLab, TilesLabProps } from "../service-map-tiles-lab"
import { defineShellLab } from "../shell-lab"

// `/lab/service-map-tiles`: the tile map (Effect UI) inside the real shell.

const Message = defineMessageUnion({ Ignored: {} })
type Message = typeof Message.Type

const flags = Effect.sync((): TilesLabProps => ({
	reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
}))

export const lab = defineShellLab("Service map tiles", {
	Model: TilesLabProps,
	Message,
	Flags: TilesLabProps,
	flags,
	init: (input: TilesLabProps) => ({ model: input }),
	update: (model: TilesLabProps, _message: Message) => ({ model }),
	view: (model: TilesLabProps, h: HtmlBuilder<Message>): Html =>
		nativeLabPage("service-map-tiles", TilesLab, model)(h),
	currentPath: "/lab/service-map-tiles",
	breadcrumbs: [{ label: "Lab", href: "/lab" }, { label: "Service map tiles" }],
})
