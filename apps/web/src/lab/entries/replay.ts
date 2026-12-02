// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { defineNativePage } from "../../native/island"
import { replayDetailPageSpec } from "../../native/pages/replays"
import { ReplayDetailPageNoDeps } from "../../native/pages/replays/detail/ReplayDetailPage"
import {
	MANIFEST,
	REPLAY_SESSION,
	SEED_ROWS,
	SESSION_ID,
	TRANSCRIPT,
} from "../../native/pages/replays/fixture-data"
import { type ReplayDetailFixture, replayDetailIslandLayers } from "../../native/pages/replays/fixtures"
import { AppRoute } from "../../route"
import type { LabData } from "../native-shell-program"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/replay?item=<state>`: the replay detail page (Effect UI) inside the real shell, its reads
// answered from fixtures: the studio, the entry states, and a session that was not recorded.

const ITEMS = ["studio", "loading", "failed", "missing", "unrecorded"] as const
type Item = (typeof ITEMS)[number]

const failure = (data: LabData) =>
	toLoadFailure(
		new Error(
			data === "worst"
				? "upstream connect error or disconnect/reset before headers. reset reason: connection termination while reading /internal/replays/getReplay"
				: "The warehouse is down",
		),
	)

const fixtureOf = (item: Item, data: LabData): ReplayDetailFixture => {
	const loaded: ReplayDetailFixture = {
		detail: { ok: REPLAY_SESSION },
		manifest: { ok: MANIFEST },
		transcript: { ok: TRANSCRIPT },
		summaries: { ok: [] },
		range: { ok: SEED_ROWS },
		spans: { ok: [] },
	}
	switch (item) {
		case "studio":
			return loaded
		case "loading":
			return {}
		case "failed":
			return { ...loaded, detail: { fail: failure(data) } }
		case "missing":
			return { ...loaded, detail: { ok: null } }
		case "unrecorded":
			return {
				...loaded,
				detail: {
					ok: { ...REPLAY_SESSION, resourceAttributes: '{"maple.session.recorded":"false"}' },
				},
				manifest: { ok: { ...MANIFEST, chunks: [] } },
			}
	}
}

export const lab = nativeShellLab("Session replay", {
	path: "/lab/replay",
	items: ITEMS,
	route: AppRoute.Replay({ sessionId: SESSION_ID, search: {} }),
	orgId: "org_lab_replay",
	page: (item, data) =>
		defineNativePage(
			"ReplayDetail",
			ReplayDetailPageNoDeps.pipe(Component.provide(replayDetailIslandLayers(fixtureOf(item, data)))),
			replayDetailPageSpec,
		),
})
