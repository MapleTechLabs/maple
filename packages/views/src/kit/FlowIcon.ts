// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { FLOW_ICONS, type FlowIconName } from "../ui/flow-icons"
import { type IconOptions, IconTree } from "./IconTree"

// `FlowIcon` (Effect UI): an icon from the trace flow's own trees (`../ui/flow-icons`), as
// `../service-map/trace-flow/flow-icon` draws it, so the flow does not pull in every icon.

export type { FlowIconName } from "../ui/flow-icons"

export const FlowIcon = <M>(h: Html.H<M>, name: FlowIconName, options: IconOptions = {}) =>
	IconTree(h, FLOW_ICONS[name], name, options)
