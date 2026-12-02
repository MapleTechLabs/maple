// Baselines: the Foldkit status page viewer's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { Message } from "../../../page/status-pages/viewer/message"
import type { Model } from "../../../page/status-pages/viewer/model"
import { init, update } from "../../../page/status-pages/viewer/update"
import { view } from "../../../page/status-pages/viewer/view"
import { VIEWER_PAGE_ID, VIEWER_STATES, type ViewerCase } from "./viewer-states"

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_parity"),
	pinnedNamespace: null,
	timeZone: "UTC",
}

const modelOf = (c: ViewerCase): Model => {
	const start = init({ _tag: "StatusPageView", pageId: c.rawPageId ?? VIEWER_PAGE_ID }, context).model
	const messages: ReadonlyArray<Message> = [
		...(c.answer === undefined
			? []
			: [
					Message.CompletedFetchView({
						key: start.snapshot.key ?? "",
						result: "ok" in c.answer ? Result.succeed(c.answer.ok) : Result.fail(c.answer.failed),
					}),
				]),
		...(c.state === undefined ? [] : [Message.PickedPreviewState({ state: c.state })]),
		...(c.width === undefined ? [] : [Message.PickedPreviewWidth({ width: c.width })]),
		...(c.scheme === undefined ? [] : [Message.PickedPreviewScheme({ scheme: c.scheme })]),
	]
	return Arr.reduce(messages, start, (model, message) => update(model, message, context).model)
}

describe("status page viewer baselines", () => {
	it.each(VIEWER_STATES)("draws %s", async (name, c) => {
		const html = await foldkitHtml((h: HtmlBuilder<unknown>) =>
			h.submodel({
				slotId: "page",
				model: modelOf(c),
				view,
				viewInputs: { context },
				toParentMessage: (m) => m,
			}),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/viewer-${name}.html`)
	})
})
