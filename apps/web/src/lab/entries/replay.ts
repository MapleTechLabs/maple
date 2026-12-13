// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Number as Num, Array as Arr } from "effect"
import { Component } from "effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { defineNativePage } from "../../island"
import { replayDetailPageSpec } from "../../pages/replays"
import { ReplayDetailPageNoDeps } from "../../pages/replays/detail/ReplayDetailPage"
import { MANIFEST, REPLAY_SESSION, SESSION_ID, TRANSCRIPT } from "../../pages/replays/fixture-data"
import { type ReplayDetailFixture, replayDetailIslandLayers } from "../../pages/replays/fixtures"
import { parseChTimestampMs } from "../../pages/replays/recording/replay-timeline"
import { AppRoute } from "../../route"
import type { LabData } from "../lab-state"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/replay?item=<state>`: the replay detail page (Effect UI) inside the real shell, its reads
// answered from fixtures: the studio, the entry states, and a session that was not recorded.

const ITEMS = ["studio", "loading", "failed", "missing", "unrecorded"] as const
type Item = (typeof ITEMS)[number]

/** A page rrweb can rebuild: a heading on a plain body, so the studio plays a real frame. */
const element = (id: number, tagName: string, childNodes: ReadonlyArray<unknown>) => ({
	type: 2,
	id,
	tagName,
	attributes: {},
	childNodes,
})
const SNAPSHOT = {
	node: {
		type: 0,
		id: 1,
		childNodes: [
			element(2, "html", [
				element(3, "head", []),
				element(4, "body", [element(5, "h1", [{ type: 3, id: 6, textContent: "Checkout" }])]),
			]),
		],
	},
	initialOffset: { top: 0, left: 0 },
}
const startMs = parseChTimestampMs(REPLAY_SESSION.startTime)
const RANGE_ROWS = [
	{
		chunk_seq: 0,
		events: [
			{
				type: 4,
				timestamp: startMs,
				data: { width: 1280, height: 720, href: "https://shop.acme.test/" },
			},
			{ type: 2, timestamp: Num.increment(startMs), data: SNAPSHOT },
		],
	},
	{
		chunk_seq: 1,
		// A visible clock makes seeking and resuming verifiable in the studio.
		events: Arr.makeBy(30, (i) => ({
			type: 3,
			timestamp: Num.sum(startMs, Num.multiply(Num.increment(i), 1000)),
			data: {
				source: 0,
				adds: [],
				removes: [],
				attributes: [],
				texts: [{ id: 6, value: `Checkout · ${Num.increment(i)}s` }],
			},
		})),
	},
]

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
		range: { ok: RANGE_ROWS },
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
