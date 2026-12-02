// Baselines: the Foldkit new page builder's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitDialog from "@maple/views/ui/dialog"
import { Array as Arr, Result, Schema, String as Str } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { Message } from "../../../page/status-pages/builder/message"
import type { Model } from "../../../page/status-pages/builder/model"
import { init, update } from "../../../page/status-pages/builder/update"
import { view } from "../../../page/status-pages/builder/view"
import { BUILDER_NOW, BUILDER_STATES, type BuilderCase, SLUG_TAKEN_FAILURE } from "./builder-states"
import { ENGINEER } from "./list-states"

const ORG = "org_parity"
const context: PageContext = { orgId: Schema.decodeSync(OrgId)(ORG), pinnedNamespace: null, timeZone: "UTC" }

const steps = (model: Model, messages: ReadonlyArray<Message>) =>
	Arr.reduce(messages, model, (current, message) => update(current, message, context).model)

const modelOf = (c: BuilderCase): Model => {
	const setup = c.setup === undefined ? "manual" : c.setup
	const start = init({ _tag: "StatusPageNew", search: setup === null ? {} : { setup } }, context).model
	const entered = steps(start, [
		Message.ReadClock({ nowMs: BUILDER_NOW }),
		Message.ComputedOrgKey({ orgKey: "b00995ea1f46" }),
		Message.CompletedFetchSession({ orgId: ORG, grants: c.grants ?? ENGINEER }),
		...(c.monitors === undefined
			? []
			: [
					Message.CompletedFetchMonitors({
						key: start.monitors.key ?? "",
						result:
							"ok" in c.monitors
								? Result.succeed(c.monitors.ok)
								: Result.fail(c.monitors.failed),
					}),
				]),
		...(c.name === undefined ? [] : [Message.ChangedName({ value: c.name })]),
		...(c.slug === undefined ? [] : [Message.ChangedSlug({ value: c.slug })]),
		...(c.customDomain === undefined ? [] : [Message.ChangedCustomDomain({ value: c.customDomain })]),
	])
	const opened =
		c.openFirstRow === true && entered.rows[0] !== undefined
			? steps(entered, [Message.ClickedRow({ key: entered.rows[0].key })])
			: entered
	const submitted =
		c.submitting !== undefined
			? steps(opened, [Message.ClickedSubmit({ mode: c.submitting })])
			: c.slugTaken === true
				? steps(opened, [
						Message.ClickedSubmit({ mode: "publish" }),
						Message.CompletedCreate({ mode: "publish", result: Result.fail(SLUG_TAKEN_FAILURE) }),
					])
				: opened
	// Settled open, as the kit's dialog baselines draw it (no opening transition frame); the edits'
	// preview stays loading, its answer is the editor's.
	return c.addSheet === true
		? {
				...steps(submitted, [Message.ClickedAddComponents()]),
				addSheet: FoldkitDialog.init("status-page-builder-add", "sheet", { isOpen: true }),
			}
		: submitted
}

describe("status page builder baselines", () => {
	it.each(BUILDER_STATES)("draws %s", async (name, c) => {
		const html = await foldkitHtml((h: HtmlBuilder<unknown>) =>
			h.submodel({
				slotId: "page",
				model: modelOf(c),
				view,
				viewInputs: { context },
				toParentMessage: (m) => m,
			}),
		).then(Str.replaceAll(' data-starting-style=""', ""))
		await expect(html).toMatchFileSnapshot(`__parity__/builder-${name}.html`)
	})
})
