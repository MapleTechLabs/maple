// Baselines: the Foldkit dashboard view's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitDialog from "@maple/views/ui/dialog"
import * as FoldkitMenu from "@maple/views/ui/menu"
import { Array as Arr, Option, Record as Rec, Result, Schema, String as Str } from "effect"
import { AsyncData } from "foldkit"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { normalizeTags } from "../../../page/dashboards/kit/tag-editor"
import { Message } from "../../../page/dashboards/view/message"
import type { Model } from "../../../page/dashboards/view/model"
import { init, update } from "../../../page/dashboards/view/update"
import { view } from "../../../page/dashboards/view/view"
import { EDITOR, RESPONSES, VIEW_NOW, VIEW_ORG, VIEW_STATES, type ViewCase } from "./view-states"

const orgId = Schema.decodeSync(OrgId)(VIEW_ORG)
const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

const steps = (model: Model, messages: ReadonlyArray<Message>) =>
	Arr.reduce(messages, model, (current, message) => update(current, message, context).model)

/** Reveal every tile, then answer each planned request (or fail the named one). */
const answer = (model: Model, c: ViewCase): Model => {
	const document = model.document
	if (document === null) return model
	const revealed = steps(
		model,
		Arr.flatMap(document.widgets, (widget) => [
			Message.MeasuredWidget({ widgetId: widget.id, widthPx: 600 }),
			Message.RevealedWidget({ widgetId: widget.id }),
		]),
	)
	if (c.answered !== true) return revealed
	return steps(
		revealed,
		Arr.flatMap(Rec.toEntries(revealed.widgets), ([id, slot]) =>
			slot.gate?._tag === "Request"
				? [
						Message.CompletedFetchWidget({
							key: slot.gate.request.key,
							result:
								c.failedWidget === id
									? Result.fail({
											title: null,
											message: "The warehouse timed out",
											kind: "runtime",
										})
									: Result.succeed(
											Option.getOrElse(Rec.get<string, unknown>(RESPONSES, id), () => ({
												data: [],
											})),
										),
						}),
					]
				: [],
		),
	)
}

// Menus and dialogs are drawn settled open, as the kit's baselines draw them.
const modelOf = (c: ViewCase): Model => {
	const start = init({ dashboardId: "dash_platform", search: c.search ?? {} }, context).model
	const entered = steps(start, [
		Message.CompletedReadClock({ nowMs: VIEW_NOW }),
		Message.CompletedFetchSession({ orgId: VIEW_ORG, grants: c.grants ?? EDITOR }),
		...(c.snapshot === undefined
			? []
			: [
					Message.TimedOutLiveDashboard({ orgId: VIEW_ORG }),
					Message.CompletedFetchDashboardFallback({
						dashboardId: "dash_platform",
						result:
							c.snapshot === "shown" && c.document != null
								? Result.succeed(c.document)
								: Result.fail(toLoadFailure(new TypeError("Failed to fetch"))),
					}),
				]),
		...(c.document === undefined || c.snapshot !== undefined
			? []
			: [
					Message.UpdatedDashboard({
						orgId: VIEW_ORG,
						maybeDocument: Option.fromNullishOr(c.document),
					}),
				]),
		// The canvas draws once measured: a 1440 px wide board.
		Message.MeasuredGrid({ width: 1200 }),
	])
	const loaded = answer(entered, c)
	const document = loaded.document
	const withState: Model = {
		...loaded,
		persistenceError: c.persistenceError ?? null,
		// An answered board has read its share links too: widget menus gain "Embed chart".
		shares: c.answered === true ? "Loaded" : loaded.shares,
		sharing: c.answered === true ? { ...loaded.sharing, shares: AsyncData.succeed([]) } : loaded.sharing,
		isImportReportOpen: c.isImportReportOpen === true,
		titleDraft: c.titleDraft ?? null,
		widgetMenuId: c.widgetMenu ?? null,
		widgetMenu: FoldkitMenu.init(`dashboard-widget-menu-${c.widgetMenu ?? ""}`, {
			isOpen: c.widgetMenu !== undefined,
		}),
		moreMenu: FoldkitMenu.init("dashboard-more-menu", { isOpen: c.isMoreMenuOpen === true }),
		pickerDialog: FoldkitDialog.init("dashboard-widget-picker", "dialog", {
			isOpen: c.isPickerOpen === true,
		}),
	}
	const tagged: Model =
		c.isTagEditorOpen !== true || document === null
			? withState
			: {
					...withState,
					tagEditor: {
						dialog: FoldkitDialog.init("dashboard-view-tags-dialog", "dialog", { isOpen: true }),
						name: document.name,
						drafts: normalizeTags(document.tags ?? []),
						input: "",
					},
				}
	return c.isShareOpen !== true
		? tagged
		: {
				...tagged,
				sharing: {
					...tagged.sharing,
					origin: "https://app.maple.dev",
					shares: AsyncData.succeed([]),
					dialog: FoldkitDialog.init("dashboard-share-dialog", "dialog", { isOpen: true }),
				},
			}
}

describe("dashboard view baselines", () => {
	it.each(VIEW_STATES)("draws %s", async (name, c) => {
		const html = await foldkitHtml((h: HtmlBuilder<unknown>) =>
			h.submodel({
				slotId: "page",
				model: modelOf(c),
				view,
				viewInputs: { context },
				toParentMessage: (m) => m,
			}),
		).then(Str.replaceAll(' data-starting-style=""', ""))
		await expect(html).toMatchFileSnapshot(`__parity__/view-${name}.html`)
	})
})
