// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Effect } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import { nativeLabPage } from "../../native/lab"
import { Lab3d } from "../service-map-3d-lab/Lab3d"
import { Lab3dProps } from "../service-map-3d-lab/model"
import { defineShellLab } from "../shell-lab"

// `/lab/service-map-3d[?failSaves=1]`: the 3D viewport (Effect UI) over the sample topology, inside
// the real shell.

const Message = defineMessageUnion({ Ignored: {} })
type Message = typeof Message.Type

const flags = Effect.sync((): Lab3dProps => ({
	reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
	failSaves: new URLSearchParams(window.location.search).get("failSaves") === "1",
}))

export const lab = defineShellLab("Service map 3D", {
	Model: Lab3dProps,
	Message,
	Flags: Lab3dProps,
	flags,
	init: (input: Lab3dProps) => ({ model: input }),
	update: (model: Lab3dProps, _message: Message) => ({ model }),
	view: (model: Lab3dProps, h: HtmlBuilder<Message>): Html =>
		nativeLabPage("service-map-3d", Lab3d, model)(h),
	currentPath: "/lab/service-map-3d",
	breadcrumbs: [{ label: "Lab", href: "/lab" }, { label: "Service map 3D" }],
})
