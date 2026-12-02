// Baselines: the Foldkit dashboards list's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitDialog from "@maple/views/ui/dialog"
import { Array as Arr, Schema, String as Str } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { normalizeTags } from "../../../page/dashboards/kit/tag-editor"
import { Message } from "../../../page/dashboards/list/message"
import type { Model } from "../../../page/dashboards/list/model"
import { init, update } from "../../../page/dashboards/list/update"
import { view } from "../../../page/dashboards/list/view"
import { ENGINEER, IMPORT_REPORT, LIST_DASHBOARDS, LIST_NOW, LIST_STATES, type ListCase } from "./list-states"

const ORG = "org_parity"
const context: PageContext = { orgId: Schema.decodeSync(OrgId)(ORG), pinnedNamespace: null, timeZone: "UTC" }

const steps = (model: Model, messages: ReadonlyArray<Message>) =>
	Arr.reduce(messages, model, (current, message) => update(current, message, context).model)

const FIRST = LIST_DASHBOARDS[0]

// Dialogs are drawn settled open, as the kit's dialog baselines draw them (no opening transition frame).
const modelOf = (c: ListCase): Model => {
	const start = init({ search: c.search ?? {} }, context).model
	const entered = steps(start, [
		Message.CompletedReadClock({ nowMs: LIST_NOW, locale: "en-US" }),
		Message.CompletedFetchSession({ orgId: ORG, grants: c.grants ?? ENGINEER }),
		Message.CompletedLoadPreferences({ favorites: c.favorites ?? [], sort: "updated" }),
		...(c.live === undefined ? [] : [Message.UpdatedDashboards({ orgId: ORG, dashboards: c.live })]),
	])
	const withFallback: Model =
		c.fallback === undefined
			? entered
			: {
					...entered,
					fallback:
						c.fallback === "failed"
							? { _tag: "Failed" }
							: { _tag: "Ready", dashboards: c.fallback.ok },
				}
	const base: Model = {
		...withFallback,
		persistenceError: c.persistenceError ?? null,
		focusedId: c.focusedId ?? null,
	}
	const deleting: Model =
		c.deleting === undefined || FIRST === undefined
			? base
			: {
					...base,
					pendingDelete: FIRST,
					deleteDialog: FoldkitDialog.init("dashboard-delete-dialog", "alert-dialog", {
						isOpen: true,
					}),
					isDeleting: c.deleting.pending,
				}
	const reported: Model =
		c.importReport !== true
			? deleting
			: {
					...deleting,
					importReport: IMPORT_REPORT,
					importReportDialog: FoldkitDialog.init("dashboard-import-report-dialog", "alert-dialog", {
						isOpen: true,
					}),
				}
	return c.editingTags !== true || FIRST === undefined
		? reported
		: {
				...reported,
				pendingTags: FIRST,
				tagEditor: {
					dialog: FoldkitDialog.init("dashboard-tags-dialog", "dialog", { isOpen: true }),
					name: FIRST.name,
					drafts: normalizeTags(FIRST.tags),
					input: "",
				},
			}
}

describe("dashboards list baselines", () => {
	it.each(LIST_STATES)("draws %s", async (name, c) => {
		const html = await foldkitHtml((h: HtmlBuilder<unknown>) =>
			h.submodel({
				slotId: "page",
				model: modelOf(c),
				view,
				viewInputs: { context },
				toParentMessage: (m) => m,
			}),
		).then(Str.replaceAll(' data-starting-style=""', ""))
		await expect(html).toMatchFileSnapshot(`__parity__/list-${name}.html`)
	})
})
