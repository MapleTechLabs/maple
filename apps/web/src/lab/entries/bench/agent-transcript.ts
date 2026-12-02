// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { buildSessionSummary, buildSessionTurns } from "@maple/agent-sessions"
import { Component } from "@effect/ui"
import { Effect, Schema } from "effect"
import { Mount } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import { agentFixtureContext } from "../../../native/pages/agent-sessions/fixtures"
import { sessionSpansFixtureLayer } from "../../../native/pages/agent-sessions/session/fixture-answers"
import { SessionPageNoDeps } from "../../../native/pages/agent-sessions/session/SessionPage"
import { nativeLabPage } from "../../../native/lab"
import { installTranscriptBench } from "../../bench/transcript-harness"
import { buildLargeSessionFixture } from "../../agent-transcript-fixture"
import { defineLabWithFlags } from "../../define"
import { toWire } from "../../session-lab"
import { ViewerFlags, viewerFlags } from "../../viewer-flags"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

// `/lab/bench/agent-transcript`: the session page's transcript (Effect UI) over a session big
// enough to hurt, `?turns=` turns of it, with the perf spec's harness.

const SESSION_ID = "transcript-bench"
const DEFAULT_TURNS = 40

const Flags = Schema.Struct({ ...ViewerFlags.fields, turns: Schema.Number })
type Flags = typeof Flags.Type

const Model = Schema.Struct({
	turns: Schema.Number,
	spanCount: Schema.Number,
	megabytes: Schema.String,
	timeZone: Schema.String,
})
type Model = typeof Model.Type

const Message = defineMessageUnion({ CompletedBenchInstall: {}, MountedNativeLabPage: {} })
type Message = typeof Message.Type

/** `window.__transcriptBench` for the perf spec, for as long as the bench is on the page. */
const InstallTranscriptBench = Mount.define("InstallTranscriptBench", {
	messages: [Message.CompletedBenchInstall],
	execute: () =>
		Effect.acquireRelease(Effect.sync(installTranscriptBench), (uninstall) =>
			Effect.sync(uninstall),
		).pipe(Effect.as(Message.CompletedBenchInstall())),
})

/** `?turns=`: a positive integer, else the default size. */
const turnsOf = (raw: string | null): number => {
	const turns = Number(raw ?? Number.NaN)
	return Number.isInteger(turns) && turns > 0 ? turns : DEFAULT_TURNS
}

const spansOf = (turns: number) => toWire(buildLargeSessionFixture(turns), SESSION_ID)

/** The native page on the bench's session, defined once per size. */
const pages = new Map<number, ReturnType<typeof nativeLabPage>>()
const sessionPage = (turns: number, timeZone: string) => {
	const known = pages.get(turns)
	if (known !== undefined) return known
	const base = agentFixtureContext("org_lab_transcript_bench")
	const page = nativeLabPage(
		`transcript-bench-${turns}`,
		SessionPageNoDeps.pipe(Component.provide(sessionSpansFixtureLayer(spansOf(turns)))),
		{
			sessionId: SESSION_ID,
			search: { view: "transcript" },
			...base,
			context: { ...base.context, timeZone },
		},
	)
	pages.set(turns, page)
	return page
}

const init = (flags: Flags) => {
	const spans = buildLargeSessionFixture(flags.turns)
	const summary = buildSessionSummary({ spans, turns: buildSessionTurns(spans) })
	return {
		model: {
			turns: flags.turns,
			spanCount: summary.spanCount,
			megabytes: (encodeJson(spans).length / 1_048_576).toFixed(1),
			timeZone: flags.timeZone,
		},
	}
}

const view = (model: Model, h: HtmlBuilder<Message>): Html =>
	h.div(
		[
			h.DataAttribute("transcript-bench", ""),
			h.Class("flex h-screen flex-col bg-background text-foreground"),
			h.OnMount(InstallTranscriptBench()),
		],
		[
			h.div(
				[h.Class("flex shrink-0 items-center gap-3 border-border border-b px-4 py-2 text-xs")],
				[
					h.span([h.Class("font-semibold")], ["Transcript bench"]),
					h.span(
						[h.Class("text-muted-foreground")],
						[
							String(model.turns),
							" turns · ",
							String(model.spanCount),
							" spans ·",
							" ",
							model.megabytes,
							" MB of spans",
						],
					),
				],
			),
			// The page draws its own scroller (`page-scroll-area`), which the harness sweeps.
			h.div([h.Class("flex min-h-0 flex-1 flex-col")], [sessionPage(model.turns, model.timeZone)(h)]),
		],
	)

export const lab = defineLabWithFlags("Agent transcript bench", {
	Model,
	Flags,
	flags: Effect.map(viewerFlags, (viewer) => ({
		...viewer,
		turns: turnsOf(new URLSearchParams(window.location.search).get("turns")),
	})),
	init,
	update: (model: Model) => ({ model }),
	view,
})
