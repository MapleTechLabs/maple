// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr } from "effect"
import { Mount } from "foldkit"
import { describe, expect, it } from "vitest"
import {
	MountRunningClock as FoldkitRunningClock,
	toolNodes,
} from "../../../../page/investigations/conversation/kit/view-tool"
import { held, pair } from "./parity-pairs"
import type { ToolPart } from "./ui-message"
import { ToolNodes } from "./view-tool"

const part = (id: string, fields: Partial<ToolPart>): ToolPart => ({
	_tag: "dynamic-tool",
	toolCallId: id,
	toolName: "query_data",
	state: "output-available",
	input: { service: "checkout", window: "1h" },
	output: { content: [{ type: "text", text: "p95 820ms" }] },
	...fields,
})

const PARTS = {
	done: part("t1", {}),
	running: part("t2", { state: "input-available", output: undefined, toolName: "search_logs" }),
	failed: part("t3", { state: "output-error", errorText: "timeout", output: undefined }),
	stopped: part("t4", { state: "output-stopped", input: {}, output: undefined }),
	bare: part("t5", { input: {}, output: undefined, toolName: "list_services" }),
}

const OPEN = new Set(["tool:t1", "tool:t3", "group:t1"])

const foldkitHost = (withClock: boolean) => ({
	isOpen: (id: string) => OPEN.has(id),
	onToggle: (id: string) => ({ toggle: id }),
	...(withClock && { clockMount: Mount.mapMessage(FoldkitRunningClock(), () => ({ clock: true })) }),
})

const nativeHost = (withClock: boolean) => ({
	isOpen: (id: string) => OPEN.has(id),
	onToggle: (id: string) => ({ toggle: id }),
	hasClock: withClock,
})

const CASES: ReadonlyArray<ReadonlyArray<ToolPart>> = [
	[PARTS.done],
	[PARTS.running],
	[PARTS.failed],
	[PARTS.stopped],
	[PARTS.bare],
	[PARTS.done, PARTS.failed, PARTS.bare, PARTS.done, PARTS.stopped],
	[PARTS.done, PARTS.running],
]

describe("tool row parity", () => {
	it.each([true, false])("draws single calls and groups (clock %s)", async (withClock) => {
		expect(
			await held(`tool-rows-${withClock}`, 
				Arr.map(CASES, (parts) =>
					pair(
						(h) => h.div([], toolNodes(h, parts, "k", foldkitHost(withClock))),
						(h) => h.div(ToolNodes(h, parts, "k", nativeHost(withClock))),
					),
				),
			),
		).toEqual(Arr.map(CASES, () => null))
	})
})
