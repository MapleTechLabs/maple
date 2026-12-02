// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { parseMarkdown } from "@foldkit/markdown/vite"
import { Array as Arr } from "effect"
import { Mount } from "foldkit"
import { describe, expect, it } from "vitest"
import {
	MountMessageScroller as FoldkitScroller,
	MountJumpToMessage as FoldkitJump,
} from "../../../../page/investigations/conversation/kit/scroller"
import { MountTurnMinimap as FoldkitMinimap } from "../../../../page/investigations/conversation/kit/turn-minimap-mount"
import { MountRunningClock as FoldkitClock } from "../../../../page/investigations/conversation/kit/view-tool"
import { transcript } from "../../../../page/investigations/conversation/kit/view-transcript"
import { FIXTURE_ANSWER, FIXTURE_THREAD, THREAD_START_MS } from "./fixture-thread"
import { differences, nulls, pair } from "./parity-pairs"
import { initMinimap, type MinimapState } from "./turn-minimap"
import type { UIMessage } from "./ui-message"
import { Transcript } from "./view-transcript"

const NOW = THREAD_START_MS + 60_000

type Variant = Readonly<{
	messages: ReadonlyArray<UIMessage>
	isLoading: boolean
	readOnly: "resolved" | "transcript" | null
	parsed: boolean
	minimap: MinimapState
	jump: string | null
	fallback: boolean
}>

const BASE: Variant = {
	messages: FIXTURE_THREAD,
	isLoading: false,
	readOnly: null,
	parsed: true,
	minimap: initMinimap(),
	jump: null,
	fallback: false,
}

const VARIANTS: ReadonlyArray<Variant> = [
	BASE,
	{ ...BASE, parsed: false, isLoading: true },
	{ ...BASE, readOnly: "transcript", jump: "m2", fallback: true },
	{
		...BASE,
		readOnly: "resolved",
		messages: [
			...FIXTURE_THREAD,
			{ id: "m5", role: "user", parts: [{ _tag: "text", text: "And now?", state: "done" }] },
		],
		isLoading: true,
	},
	{
		...BASE,
		minimap: { railWidth: 1200, visibleIds: ["m1", "m2"], activeIndex: 0 },
		messages: [
			...FIXTURE_THREAD,
			{ id: "m6", role: "user", parts: [{ _tag: "text", text: "Second question", state: "done" }] },
		],
	},
	{ ...BASE, messages: [] },
	{ ...BASE, messages: [], fallback: true },
]

const markdownOf = (parsed: boolean) =>
	parsed ? { [FIXTURE_ANSWER]: { document: parseMarkdown(FIXTURE_ANSWER), isStale: false } } : {}

const shared = (variant: Variant) => ({
	isOpen: (id: string) => id === "tool:t2",
	onToggle: (id: string) => ({ toggle: id }),
	markdown: markdownOf(variant.parsed),
	timeZone: "UTC",
	nowMs: NOW,
	isLoading: variant.isLoading,
	readOnly: variant.readOnly,
	minimap: variant.minimap,
})

describe("transcript parity", () => {
	it("draws a thread in each state", async () => {
		expect(
			await differences(
				Arr.map(VARIANTS, (variant) =>
					pair(
						(h) =>
							transcript(
								h,
								{
									...shared(variant),
									clockMount: Mount.mapMessage(FoldkitClock(), () => ({ clock: true })),
									copies: {},
									onCopy: (id, message) => ({ id, message }),
									scrollerMount: Mount.mapMessage(
										FoldkitScroller({ focusMessageId: null }),
										() => ({ s: 1 }),
									),
									minimapMount: Mount.mapMessage(FoldkitMinimap(), (message) => ({
										message,
									})),
									...(variant.fallback && { fallback: h.p([], ["Report"]) }),
									...(variant.jump !== null && {
										jump: {
											messageId: variant.jump,
											mount: Mount.mapMessage(
												FoldkitJump({ messageId: variant.jump }),
												() => ({ j: 1 }),
											),
										},
									}),
								},
								variant.messages,
								() => h.p([], ["Empty"]),
							),
						(h) =>
							Transcript(
								h,
								{
									...shared(variant),
									hasClock: true,
									focusMessageId: null,
									onMinimap: (event) => ({ event }),
									...(variant.fallback && { fallback: h.p("Report") }),
									...(variant.jump !== null && { jumpMessageId: variant.jump }),
								},
								variant.messages,
								() => h.p("Empty"),
							),
					),
				),
			),
		).toEqual(nulls(VARIANTS.length))
	})
})
