/** The status page viewer's states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import { StatusPagePublicId } from "@maple/domain/http/v2"
import type { StatusPagePublicSnapshot } from "@maple/domain/status-page"
import { makeSnapshot } from "@maple/status-page/fixtures"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Schema } from "effect"
import { pageId } from "../../../page/status-pages/shared/test-pages"
import type { PreviewScheme, PreviewState, PreviewWidth } from "./preview-model"

/** The route segment of the fixture page (`stp_…`). */
export const VIEWER_PAGE_ID = Schema.encodeSync(StatusPagePublicId)(pageId(1))

type Visibility = StatusPagePublicSnapshot["page"]["visibility"]
type Appearance = StatusPagePublicSnapshot["page"]["theme"]["appearance"]

/** The fixture page as members read it, of `visibility` in `appearance`. */
export const viewerSnapshot = (
	visibility: Visibility = "public",
	appearance: Appearance = "light",
): StatusPagePublicSnapshot => {
	const snapshot = makeSnapshot()
	return {
		...snapshot,
		page: { ...snapshot.page, visibility, theme: { ...snapshot.page.theme, appearance } },
	}
}

export type ViewerCase = Readonly<{
	/** The route segment; `VIEWER_PAGE_ID` unless the case is a bad id. */
	rawPageId?: string
	/** The read's answer; absent while it loads. */
	answer?: { readonly ok: StatusPagePublicSnapshot } | { readonly failed: LoadFailure }
	state?: PreviewState
	width?: PreviewWidth
	scheme?: PreviewScheme
}>

const NOT_FOUND: LoadFailure = { ...toLoadFailure(new Error("gone")), code: "status_page_not_found" }

export const VIEWER_STATES: ReadonlyArray<readonly [string, ViewerCase]> = [
	["loading", {}],
	["bad-id", { rawPageId: "nope" }],
	["not-found", { answer: { failed: NOT_FOUND } }],
	["failed", { answer: { failed: toLoadFailure(new Error("unavailable")) } }],
	["public", { answer: { ok: viewerSnapshot("public") } }],
	["password", { answer: { ok: viewerSnapshot("password") } }],
	["internal", { answer: { ok: viewerSnapshot("internal") } }],
	["all-clear", { answer: { ok: viewerSnapshot() }, state: "operational" }],
	["outage", { answer: { ok: viewerSnapshot() }, state: "outage" }],
	["maintenance", { answer: { ok: viewerSnapshot() }, state: "maintenance" }],
	["mobile", { answer: { ok: viewerSnapshot() }, width: "mobile" }],
	["auto-light", { answer: { ok: viewerSnapshot("public", "auto") } }],
	["auto-dark", { answer: { ok: viewerSnapshot("public", "auto") }, scheme: "dark" }],
]
