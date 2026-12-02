// Baselines: the Foldkit widget editor's HTML per state (its topbar actions, then the page),
// written while it still renders.
import { OrgId } from "@maple/domain"
import { foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitDialog from "@maple/views/ui/dialog"
import { Array as Arr, Option, Result, Schema, String as Str } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { PageContext } from "../../../page/contract"
import { Message } from "../../../page/dashboards/widget/message"
import type { Model } from "../../../page/dashboards/widget/model"
import { update } from "../../../page/dashboards/widget/page-update"
import { init } from "../../../page/dashboards/widget/update"
import { topbarActions, view } from "../../../page/dashboards/widget/view"
import {
	EDITOR,
	EDITOR_BOARD,
	PREVIEW_RESPONSE,
	WIDGET_NOW,
	WIDGET_ORG,
	WIDGET_STATES,
	type WidgetCase,
} from "./widget-states"

const orgId = Schema.decodeSync(OrgId)(WIDGET_ORG)
const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

const steps = (model: Model, messages: ReadonlyArray<Message>) =>
	Arr.reduce(messages, model, (current, message) => update(current, message, context).model)

const answerPreview = (model: Model, c: WidgetCase): Model => {
	if (c.preview === undefined) return model
	const measured = steps(model, [Message.MeasuredPreview({ widthPx: 800 })])
	const gate = measured.gate
	return gate?._tag !== "Request"
		? measured
		: steps(measured, [
				Message.CompletedFetchWidget({
					key: gate.request.key,
					result:
						c.preview === "failed"
							? Result.fail({
									title: null,
									message: "The warehouse timed out",
									kind: "runtime",
								})
							: Result.succeed(PREVIEW_RESPONSE),
				}),
			])
}

const modelOf = (c: WidgetCase): Model => {
	const start = init({ dashboardId: "dash_platform", widgetId: c.widgetId, search: {} }, context).model
	const entered = steps(start, [
		Message.CompletedReadClock({ nowMs: WIDGET_NOW }),
		Message.CompletedFetchSession({ orgId: WIDGET_ORG, grants: c.grants ?? EDITOR }),
		Message.CompletedLoadChartRuntime(),
		Message.ResolvedThemeColors({ colors: {} }),
		...(c.isPending === true
			? []
			: [Message.UpdatedDashboard({ orgId: WIDGET_ORG, maybeDocument: Option.some(EDITOR_BOARD) })]),
	])
	const previewed = answerPreview(entered, c)
	const titled =
		c.title === undefined ? previewed : steps(previewed, [Message.ChangedTitle({ value: c.title })])
	return {
		...titled,
		isSaving: c.isSaving === true,
		// The leave confirmation drawn settled open.
		...(c.isLeaveOpen === true
			? {
					leaveDialog: FoldkitDialog.init("widget-editor-leave-dialog", "alert-dialog", {
						isOpen: true,
					}),
					pendingLeaveUrl: "/dashboards",
				}
			: {}),
	}
}

// A route widget opens as builder drafts with `crypto.randomUUID` ids: count them instead.
beforeEach(() => {
	let next = 0
	vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
		next += 1
		return `00000000-0000-4000-8000-${String(next).padStart(12, "0")}`
	})
})

describe("widget editor baselines", () => {
	it.each(WIDGET_STATES)("draws %s", async (name, c) => {
		const model = modelOf(c)
		const html = await foldkitHtml((h: HtmlBuilder<unknown>) =>
			h.div(
				[],
				[
					h.submodel({
						slotId: "topbar",
						model,
						view: topbarActions,
						viewInputs: { context },
						toParentMessage: (m) => m,
					}),
					h.submodel({
						slotId: "page",
						model,
						view,
						viewInputs: { context },
						toParentMessage: (m) => m,
					}),
				],
			),
		).then(Str.replaceAll(' data-starting-style=""', ""))
		await expect(html).toMatchFileSnapshot(`__parity__/widget-${name}.html`)
	})
})
