// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The MCP pages' shared Commands, and the message fields every MCP page carries. */
import { Command } from "@effect/ui"
import { RELOAD_SPIN, SEARCH_DEBOUNCE } from "@maple/views/data/timing.helpers"
import { Effect, Schema } from "effect"
import { TimeSearchPatch } from "../../kit/TimeRangePicker"
import { McpTag } from "../../queries/mcp"
import { SEMCONV_MCP_URL } from "./view-data"

/** The header's time controls and the quiet states' way out, on every MCP page. */
export const TimeMessages = {
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	/** A range wider than the picker allows: dropped, as the Foldkit hub dropped it. */
	RejectedTimeRange: {},
	/** A chart's or spark's message the page keeps no state for. */
	Ignored: {},
} as const

/** How long Reload shows its spinner, answered with the page's own message. */
export const reloadSpin = <M>(name: string, toMessage: (version: number) => M) =>
	Command.make(name, { args: { version: Schema.Number } }, ({ version }) =>
		Effect.as(Effect.sleep(RELOAD_SPIN), toMessage(version)),
	)

/** The search box's debounce, answered with the page's own message. */
export const debounceSearch = <M>(name: string, toMessage: (version: number) => M) =>
	Command.make(name, { args: { version: Schema.Number } }, ({ version }) =>
		Effect.as(Effect.sleep(SEARCH_DEBOUNCE), toMessage(version)),
	)

/** Try again and Reload: every MCP read refetches. */
export class RefreshMcp extends Command.Service<RefreshMcp>()("mcp/Refresh", {
	invalidates: () => [McpTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** "Instrument an MCP server": the MCP conventions, in a new tab. */
export class OpenMcpConventions extends Command.Service<OpenMcpConventions>()("mcp/OpenConventions", {}) {
	static readonly layer = this.toLayer(() =>
		Effect.sync(() => {
			window.open(SEMCONV_MCP_URL, "_blank", "noopener,noreferrer")
		}),
	)
}
