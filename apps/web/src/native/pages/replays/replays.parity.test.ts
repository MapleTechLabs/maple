// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each replay detail state's HTML is held to the baseline the Foldkit page drew (`__parity__/detail-<state>.html`).
import { OrgId } from "@maple/domain"
import { toLoadFailure, type LoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Layer, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { subscribedRange } from "./detail/loader"
import { ReplayDetailMessage as Msg } from "./detail/messages"
import type { Model } from "./detail/model"
import { replayDetailProbe } from "./detail/ReplayDetailPage"
import { init, update } from "./detail/update"
import { DETAIL_NOW, MANIFEST, REPLAY_SESSION, SEED_ROWS, SESSION_ID, TRANSCRIPT } from "./fixture-data"
import { replayDetailFixtureProps } from "./fixtures"
import { prepareParsedRange } from "./recording/replay-prepare"

const failure: LoadFailure = toLoadFailure(new Error("The warehouse is down"))
const context = { orgId: Schema.decodeSync(OrgId)("org_parity") }
const step = (model: Model, message: Msg) => update(model, message, context).model

/** A detail state: the session read (or still out), and how far its replay loaded. */
type DetailState = readonly [
	name: string,
	detail: "session" | "missing" | "failed" | "loading",
	stage: "entered" | "loaded" | "seeded",
	local: ReadonlyArray<Msg>,
]

/** The page's Model for a state, folded through its own `init` and `update` as the reads answer. */
export const detailModelOf = ([, detail, stage, local]: DetailState): Model => {
	const start = step(
		init({ sessionId: SESSION_ID, search: {} }, context).model,
		Msg.CompletedResolveClock({ nowMs: DETAIL_NOW }),
	)
	const answered =
		detail === "loading"
			? start
			: step(
					start,
					Msg.CompletedFetchDetail({
						key: start.detail.key ?? "",
						result:
							detail === "failed"
								? Result.fail(failure)
								: Result.succeed(detail === "missing" ? null : REPLAY_SESSION),
					}),
				)
	const loaded =
		stage === "entered"
			? answered
			: Arr.reduce(
					[
						Msg.CompletedFetchManifest({
							key: answered.manifest.key ?? "",
							result: Result.succeed(MANIFEST),
						}),
						Msg.CompletedFetchTranscript({
							key: answered.transcript.key ?? "",
							result: Result.succeed(TRANSCRIPT),
						}),
					],
					answered,
					step,
				)
	const seeded =
		stage === "seeded"
			? step(
					loaded,
					Msg.CompletedFetchRange({
						key: loaded.loader.range.key ?? "",
						result: Result.succeed(
							Effect.runSync(prepareParsedRange(subscribedRange(loaded), SEED_ROWS)),
						),
					}),
				)
			: loaded
	return Arr.reduce(local, seeded, step)
}

export const DETAIL_STATES: ReadonlyArray<DetailState> = [
	["detail-loading", "loading", "entered", []],
	["detail-failed", "failed", "entered", []],
	["detail-missing", "missing", "entered", []],
	["detail-loaded", "session", "loaded", []],
	["detail-seeded", "session", "seeded", []],
	["detail-errors-filter", "session", "seeded", [Msg.PickedEventFilter({ filter: "error" })]],
	["detail-session-tab", "session", "seeded", [Msg.PickedRailTab({ tab: "session" })]],
]

describe("replay detail parity", () => {
	it.each(DETAIL_STATES)("%s", async (...state) => {
		const html = await componentHtml(
			replayDetailProbe(detailModelOf(state)),
			replayDetailFixtureProps(SESSION_ID),
			Layer.empty,
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${state[0]}.html`)
	})
})
