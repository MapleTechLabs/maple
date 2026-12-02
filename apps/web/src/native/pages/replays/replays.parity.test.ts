// Baselines: the Foldkit replays pages' HTML per state (list and detail), written while they still render.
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
import { Message as ListMessage } from "../../../page/replays/list/message"
import type { Model as ListModel } from "../../../page/replays/list/model"
import { init as listInit, update as listUpdate } from "../../../page/replays/list/update"
import { view as listView } from "../../../page/replays/list/view"
import {
	DETAIL_NOW,
	FACETS,
	LIST_NOW,
	LIST_WINDOW,
	MANIFEST,
	REPLAY_SESSION,
	SEED_ROWS,
	SESSION_ID,
	sessionRow,
	TRANSCRIPT,
} from "./fixture-data"
import type { Search } from "../../../page/replays/list/model"

const failure: LoadFailure = toLoadFailure(new Error("The warehouse is down"))

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_parity"),
	pinnedNamespace: null,
	timeZone: "UTC",
}

const listStep = (model: ListModel, message: ListMessage) => listUpdate(model, message, context).model

/** A list state: the search, presence (or still loading), the first page, the facets, more pages. */
type ListState = readonly [
	name: string,
	search: Search,
	presence: "present" | "absent" | "loading",
	first: ReadonlyArray<ReturnType<typeof sessionRow>> | "failed" | "loading",
	options: Readonly<{ cursor?: string; facets?: "failed"; next?: "failed" }>,
]

const rowsWindow = (count: number) =>
	ListMessage.ChangedVirtualWindow({
		window: {
			rows: Arr.makeBy(count, (i) => ({ index: i, start: i * 59, end: (i + 1) * 59 })),
			totalSize: count * 59,
			scrollMargin: 0,
		},
	})

const listModelOf = ([, search, presence, first, options]: ListState): ListModel => {
	const resolved = listStep(
		listInit({ search }, context).model,
		ListMessage.CompletedResolveWindow({ window: LIST_WINDOW, nowMs: LIST_NOW, mode: "Load" }),
	)
	const present =
		presence === "loading"
			? resolved
			: listStep(
					resolved,
					ListMessage.CompletedLoadSignalPresence({
						result: Result.succeed({ sessions: { status: presence, lastSeenMs: null } }),
					}),
				)
	const withFacets = listStep(
		present,
		ListMessage.CompletedFetchFacets({
			key: present.facets.key ?? "",
			result: options.facets === "failed" ? Result.fail(failure) : Result.succeed(FACETS),
		}),
	)
	if (first === "loading") return withFacets
	const answered = listStep(
		withFacets,
		ListMessage.CompletedFetchFirstPage({
			key: withFacets.firstPage.key ?? "",
			result:
				first === "failed"
					? Result.fail(failure)
					: Result.succeed({
							rows: first,
							hasMore: options.cursor !== undefined,
							nextCursor: options.cursor ?? null,
						}),
		}),
	)
	const windowed = listStep(answered, rowsWindow(first === "failed" ? 0 : first.length))
	if (options.next !== "failed") return windowed
	const asked = listStep(windowed, ListMessage.ReachedListEnd())
	return listStep(
		asked,
		ListMessage.CompletedFetchNextPage({
			key: asked.pagination.key ?? "",
			generation: asked.pagination.generation,
			cursor: options.cursor ?? "",
			result: Result.fail(failure),
		}),
	)
}

const ROWS = [
	sessionRow("a11ce5e55100c0ffee00000000000002", "Maria Garcia"),
	sessionRow("b0b5e55100c0ffee000000000000003"),
]

export const LIST_STATES: ReadonlyArray<ListState> = [
	["list-loading", {}, "loading", "loading", {}],
	["list-loaded", {}, "present", ROWS, {}],
	["list-has-more", {}, "present", ROWS, { cursor: "cursor-1" }],
	["list-next-failed", {}, "present", ROWS, { cursor: "cursor-1", next: "failed" }],
	["list-empty-presence-loading", {}, "loading", [], {}],
	["list-empty-absent", {}, "absent", [], {}],
	["list-empty-filtered", { browser: "Firefox" }, "present", [], {}],
	["list-failed", {}, "present", "failed", {}],
	["list-facets-failed", {}, "present", ROWS, { facets: "failed" }],
	["list-errors-filter", { hasErrors: true }, "present", ROWS, {}],
	["list-group", { groupId: "org_acme_1" }, "present", ROWS, {}],
]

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
	it.each(LIST_STATES)("%s", async (...state) => {
		const html = await foldkitHtml<ListMessage>((h) => listView(listModelOf(state), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${state[0]}.html`)
	})
	it.each(DETAIL_STATES)("%s", async (...state) => {
		const html = await foldkitHtml<DetailMessage>((h) => detailView(detailModelOf(state), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${state[0]}.html`)
	})
})
