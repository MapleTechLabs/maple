// Baselines: the Foldkit status pages list's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitDialog from "@maple/views/ui/dialog"
import { Array as Arr, Result, Schema, String as Str } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { Message } from "../../../page/status-pages/list/message"
import type { Model } from "../../../page/status-pages/list/model"
import { DELETE_DIALOG_ID, init, update } from "../../../page/status-pages/list/update"
import { view } from "../../../page/status-pages/list/view"
import { pageId } from "../../../page/status-pages/shared/test-pages"
import { ENGINEER, type ListCase, LIST_NOW, LIST_ORG_KEY, LIST_STATES } from "./list-states"

const ORG = "org_parity"
const context: PageContext = { orgId: Schema.decodeSync(OrgId)(ORG), pinnedNamespace: null, timeZone: "UTC" }

const steps = (model: Model, messages: ReadonlyArray<Message>) =>
	Arr.reduce(messages, model, (current, message) => update(current, message, context).model)

const modelOf = (c: ListCase): Model => {
	const start = init({ _tag: "StatusPages" }, context).model
	const entered = steps(start, [
		Message.ReadClock({ nowMs: LIST_NOW }),
		...(c.noOrgKey === true ? [] : [Message.ComputedOrgKey({ orgKey: LIST_ORG_KEY })]),
		Message.CompletedFetchSession({ orgId: ORG, grants: c.grants ?? ENGINEER }),
		...(c.answer === undefined
			? []
			: [
					Message.CompletedFetchPages({
						key: start.pages.key ?? "",
						result: "ok" in c.answer ? Result.succeed(c.answer.ok) : Result.fail(c.answer.failed),
					}),
				]),
	])
	// `ReadClock` follows each answer; the fixture keeps its clock.
	const clocked = { ...entered, nowMs: LIST_NOW }
	if (c.deleting === undefined) return clocked
	return {
		...clocked,
		deletingPageId: pageId(1),
		// Settled open, as the kit's dialog baselines draw it (no opening transition frame).
		deleteDialog: FoldkitDialog.init(DELETE_DIALOG_ID, "alert-dialog", { isOpen: true }),
		isDeleting: c.deleting.pending,
	}
}

describe("status pages list baselines", () => {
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
