// Baselines: the Foldkit replay detail page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { toLoadFailure, type LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { Message as DetailMessage } from "../../../page/replays/detail/message"
import type { Model as DetailModel } from "../../../page/replays/detail/model"
import { init as detailInit, update as detailUpdate } from "../../../page/replays/detail/update"
import { view as detailView } from "../../../page/replays/detail/view"
import { DETAIL_NOW, MANIFEST, REPLAY_SESSION, SEED_ROWS, SESSION_ID, TRANSCRIPT } from "./fixture-data"

const failure: LoadFailure = toLoadFailure(new Error("The warehouse is down"))

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_parity"),
	pinnedNamespace: null,
	timeZone: "UTC",
}

const detailStep = (model: DetailModel, message: DetailMessage) => detailUpdate(model, message, context).model

/** A detail state: the session read (or still out), and how far its replay loaded. */
type DetailState = readonly [
	name: string,
	detail: "session" | "missing" | "failed" | "loading",
	stage: "entered" | "loaded" | "seeded",
	local: ReadonlyArray<DetailMessage>,
]

const detailModelOf = ([, detail, stage, local]: DetailState): DetailModel => {
	const start = detailStep(
		detailInit({ sessionId: SESSION_ID, search: {} }, context).model,
		DetailMessage.CompletedResolveClock({ nowMs: DETAIL_NOW }),
	)
	const answered =
		detail === "loading"
			? start
			: detailStep(
					start,
					DetailMessage.CompletedFetchDetail({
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
						DetailMessage.CompletedFetchManifest({
							key: answered.manifest.key ?? "",
							result: Result.succeed(MANIFEST),
						}),
						DetailMessage.CompletedFetchTranscript({
							key: answered.transcript.key ?? "",
							result: Result.succeed(TRANSCRIPT),
						}),
					],
					answered,
					detailStep,
				)
	const seeded =
		stage === "seeded"
			? detailStep(
					loaded,
					DetailMessage.CompletedFetchRange({
						key: loaded.loader.range.key ?? "",
						result: Result.succeed(SEED_ROWS),
					}),
				)
			: loaded
	return Arr.reduce(local, seeded, detailStep)
}

export const DETAIL_STATES: ReadonlyArray<DetailState> = [
	["detail-loading", "loading", "entered", []],
	["detail-failed", "failed", "entered", []],
	["detail-missing", "missing", "entered", []],
	["detail-loaded", "session", "loaded", []],
	["detail-seeded", "session", "seeded", []],
	["detail-errors-filter", "session", "seeded", [DetailMessage.PickedEventFilter({ filter: "error" })]],
	["detail-session-tab", "session", "seeded", [DetailMessage.PickedRailTab({ tab: "session" })]],
]

describe("replays (Foldkit baselines)", () => {
	it.each(DETAIL_STATES)("%s", async (...state) => {
		const html = await foldkitHtml<DetailMessage>((h) => detailView(detailModelOf(state), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${state[0]}.html`)
	})
})
