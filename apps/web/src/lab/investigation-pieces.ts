// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The investigation views a Foldkit lab page shows (the worst-case lab, the kit's code section),
 * as native lab pages it mounts in place.
 */
import { Command, UiSchema } from "@effect/ui"
import { Html as EffectHtml } from "@effect/ui/html"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { Array as Arr, Schema } from "effect"
import { nativeLabPage } from "../native/lab"
import { highlight, highlightKey } from "../native/pages/investigations/conversation/code-highlight"
import type { ToolPart } from "../native/pages/investigations/conversation/ui-message"
import { CodeBlock } from "../native/pages/investigations/conversation/view-code"
import { ToolStandalone } from "../native/pages/investigations/conversation/view-tool"
import { VerdictCard } from "../native/pages/investigations/detail/view-verdict"
import { verdict } from "./worst-case-docs"

const LONG_TOOL = "mcp__maple__query_traces_by_service_and_time_window"

/** The two tool calls: a settled call with its argument and result, and a live one. */
const toolParts = (isDemo: boolean): ReadonlyArray<ToolPart> => {
	const toolName = isDemo ? "query_traces" : LONG_TOOL
	const service = isDemo ? "api" : "checkout-service-payments-reconciliation-worker-eu-west-1"
	return [
		{
			_tag: "dynamic-tool",
			toolCallId: "wc-tool-1",
			toolName,
			state: "output-available",
			input: { service },
			output: "ok",
		},
		{ _tag: "dynamic-tool", toolCallId: "wc-tool-2", toolName, state: "input-available", input: {} },
	]
}

const ToolMessage = UiSchema.TaggedEnum({ Toggled: { id: Schema.String } })

/** The tool header over a long tool and service name; a row opens and closes in place. */
const ToolRows = EffectHtml.component({
	name: "WorstCaseToolRows",
	props: Schema.Struct({ isDemo: Schema.Boolean }),
	model: Schema.Struct({ open: Schema.Array(Schema.String) }),
	message: ToolMessage,
}).make({
	init: () => ({ open: [] }),
	update: {
		Toggled: ($, { id }) =>
			$.evolve({
				open: (open) => (open.includes(id) ? Arr.filter(open, (each) => each !== id) : [...open, id]),
			}),
	},
	view: (h, model) =>
		h.div.class("contents").children(
			Arr.map(toolParts(h.props.isDemo), (part) =>
				ToolStandalone(h, part, {
					isOpen: (id) => model.open.includes(id),
					onToggle: (id) => ToolMessage.Toggled({ id }),
				}),
			),
		),
})

export const worstCaseTools = {
	demo: nativeLabPage("wc-tools-demo", ToolRows, { isDemo: true }),
	worst: nativeLabPage("wc-tools-worst", ToolRows, { isDemo: false }),
}

const NOW = Date.now()

const Verdict = EffectHtml.component({
	name: "WorstCaseVerdict",
	props: Schema.Struct({ mode: Schema.Literals(["demo", "worst"]) }),
	model: Schema.Struct({}),
	message: UiSchema.TaggedEnum({ Noop: {} }),
}).make({
	init: () => ({}),
	update: { Noop: ($) => $.model },
	view: (h) => VerdictCard(h, verdict(h.props.mode), NOW),
})

export const worstCaseVerdict = {
	demo: nativeLabPage("wc-verdict-demo", Verdict, { mode: "demo" }),
	worst: nativeLabPage("wc-verdict-worst", Verdict, { mode: "worst" }),
}

const FENCE = `from opentelemetry import trace\n\ntracer = trace.get_tracer(__name__)\n\ndef get_order(id: int):\n    with tracer.start_as_current_span("get_order") as span:\n        span.set_attribute("order.id", id)  # tag it\n        return db.fetch(id) or None`

const LoadHighlighter = Command.make("LoadLabHighlighter", {}, () => awaitHighlighter)

const FenceMessage = UiSchema.TaggedEnum({ LoadedHighlighter: {}, Copied: {} })

/** A chat fence: plain until the highlighter has loaded, then coloured. */
const ChatFence = EffectHtml.component({
	name: "KitChatFence",
	model: Schema.Struct({ isReady: Schema.Boolean }),
	message: FenceMessage,
}).make({
	init: ($) =>
		$.set({ isReady: false }).run(
			LoadHighlighter.make({}).pipe(Command.map(() => FenceMessage.LoadedHighlighter())),
		),
	update: {
		LoadedHighlighter: ($) => $.evolve({ isReady: true }),
		Copied: ($) => $.model,
	},
	// Read per render: the tokens are plain until the highlighter has loaded.
	view: (h) =>
		CodeBlock(
			h,
			{
				highlights: { [highlightKey("py", FENCE)]: highlight("py", FENCE) },
				onCopy: () => FenceMessage.Copied(),
				onDownload: () => FenceMessage.Copied(),
			},
			FENCE,
			"py",
		),
})

export const chatFence = nativeLabPage("kit-chat-fence", ChatFence, {})
