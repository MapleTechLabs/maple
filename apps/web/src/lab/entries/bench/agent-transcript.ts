// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { buildSessionSummary, buildSessionTurns } from "@maple/agent-sessions"
import { Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { agentFixtureContext } from "../../../native/pages/agent-sessions/fixtures"
import { sessionSpansFixtureLayer } from "../../../native/pages/agent-sessions/session/fixture-answers"
import { SessionPageNoDeps } from "../../../native/pages/agent-sessions/session/SessionPage"
import { buildLargeSessionFixture } from "../../agent-transcript-fixture"
import { installTranscriptBench } from "../../bench/transcript-harness"
import { labMount, nativeLab } from "../../native-lab"
import { toWire } from "../../session-lab"
import { viewerFlags } from "../../viewer-flags"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

// `/lab/bench/agent-transcript`: the session page's transcript (Effect UI) over a session big
// enough to hurt, `?turns=` turns of it, with the perf spec's harness (`window.__transcriptBench`).

const SESSION_ID = "transcript-bench"
const DEFAULT_TURNS = 40

/** `?turns=`: a positive integer, else the default size. */
const turnsOf = (raw: string | null): number => {
	const turns = Number(raw ?? Number.NaN)
	return Number.isInteger(turns) && turns > 0 ? turns : DEFAULT_TURNS
}

/** The bench's header over the native session page on a session of `turns` turns. */
const benchPage = (turns: number, timeZone: string) => {
	const spans = buildLargeSessionFixture(turns)
	const summary = buildSessionSummary({ spans, turns: buildSessionTurns(spans) })
	const megabytes = (encodeJson(spans).length / 1_048_576).toFixed(1)
	const Session = SessionPageNoDeps.pipe(
		Component.provide(sessionSpansFixtureLayer(toWire(spans, SESSION_ID))),
	)
	const base = agentFixtureContext("org_lab_transcript_bench")
	return Html.component({ name: "TranscriptBench", model: Schema.Struct({}), message: Schema.Never }).make({
		init: () => ({}),
		update: ($) => $.model,
		view: (h) =>
			h.div
				.attrs({
					"data-transcript-bench": "",
					class: "flex h-screen flex-col bg-background text-foreground",
				})
				.children(
					h.div
						.class("flex shrink-0 items-center gap-3 border-border border-b px-4 py-2 text-xs")
						.children(
							h.span.class("font-semibold").children("Transcript bench"),
							h.span
								.class("text-muted-foreground")
								.children(
									`${turns} turns · ${summary.spanCount} spans · ${megabytes} MB of spans`,
								),
						),
					// The page draws its own scroller (`page-scroll-area`), which the harness sweeps.
					h.div.class("flex min-h-0 flex-1 flex-col").children(
						Session(h, {
							key: `transcript-bench-${turns}`,
							props: {
								sessionId: SESSION_ID,
								search: { view: "transcript" },
								...base,
								context: { ...base.context, timeZone },
							},
						}),
					),
				),
	})
}

export const lab = nativeLab("Agent transcript bench", (search) => {
	installTranscriptBench()
	const { timeZone } = Effect.runSync(viewerFlags)
	return labMount("transcript-bench", benchPage(turnsOf(search.get("turns")), timeZone), {})
})
