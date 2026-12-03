// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { parseMarkdown } from "@/native/model/kit/markdown-parse"
import { Array as Arr, Option } from "effect"
import { describe, expect, it } from "vitest"
import { FIXTURE_ANSWER, FIXTURE_THREAD, THREAD_START_MS } from "./fixture-thread"
import { held, nulls, rendered } from "./parity-pairs"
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
	parsed
		? { [FIXTURE_ANSWER]: { document: Option.getOrNull(parseMarkdown(FIXTURE_ANSWER)), isStale: false } }
		: {}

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
			await held(
				"transcript",
				Arr.map(VARIANTS, (variant) =>
					rendered((h) =>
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
