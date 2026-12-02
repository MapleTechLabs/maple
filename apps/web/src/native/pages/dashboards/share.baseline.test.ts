// Baselines: the Foldkit share page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Option, Record as Rec, Schema, String as Str } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { Message } from "../../../page/share/message"
import { type Model, SharedDashboard, type WidgetState } from "../../../page/share/model"
import { init, update } from "../../../page/share/update"
import { view } from "../../../page/share/view"
import {
	GROUPED_WIDGETS,
	SECTIONS,
	SHARE_NOW,
	SHARE_STATES,
	SHARE_STATES_BY_WIDGET,
	SHARE_TOKEN,
	SHARE_WIDGETS,
	type ShareCase,
} from "./share-states"

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("public"),
	pinnedNamespace: null,
	timeZone: "UTC",
}

const steps = (model: Model, messages: ReadonlyArray<Message>) =>
	Arr.reduce(messages, model, (current, message) => update(current, message, "UTC").model)

export const sharedOf = (c: ShareCase): SharedDashboard => {
	const dashboard = {
		id: "dash_platform",
		name: "Platform overview",
		timeRange: { type: "relative", value: "6h" },
		widgets:
			c.scope === "widget" ? [SHARE_WIDGETS[1]] : c.grouped === true ? GROUPED_WIDGETS : SHARE_WIDGETS,
		sections: c.grouped === true ? SECTIONS : [],
	}
	return Schema.decodeSync(SharedDashboard)({
		mode: c.mode ?? "public",
		scope: c.scope ?? "dashboard",
		embeddable: c.embeddable === true,
		dashboard:
			c.refreshIntervalSeconds === undefined
				? dashboard
				: { ...dashboard, refreshIntervalSeconds: c.refreshIntervalSeconds },
	})
}

const stateOf = (c: ShareCase, id: string): WidgetState | undefined =>
	c.failedWidget === id
		? { _tag: "Error", message: "The warehouse timed out", kind: "runtime" }
		: Option.getOrUndefined(Rec.get<string, WidgetState>(SHARE_STATES_BY_WIDGET, id))

const modelOf = (c: ShareCase): Model => {
	const start = init({ token: SHARE_TOKEN, search: c.search ?? {} }).model
	if (c.isPending === true) return start
	const share = sharedOf(c)
	const resolved = steps(start, [
		Message.CompletedResolveClock({ nowMs: SHARE_NOW }),
		Message.CompletedReadFrame({ isFramed: c.isFramed === true }),
		Message.CompletedResolveShare({
			token: SHARE_TOKEN,
			resolve: c.error === undefined ? { _tag: "Ready", share } : { _tag: "Failed", error: c.error },
		}),
		Message.MeasuredGrid({ width: 1200 }),
	])
	const tabbed: Model =
		c.sectionTab === undefined ? resolved : { ...resolved, sectionView: { tab: c.sectionTab } }
	if (c.answered !== true) return tabbed
	const states = Rec.fromEntries(
		Arr.flatMap(share.dashboard.widgets, (widget) => {
			const state = stateOf(c, widget.id)
			return state === undefined ? [] : [[widget.id, state] as const]
		}),
	)
	return { ...tabbed, states: { ...tabbed.states, ...states } }
}

describe("share page baselines", () => {
	it.each(SHARE_STATES)("draws %s", async (name, c) => {
		const html = await foldkitHtml((h: HtmlBuilder<unknown>) =>
			h.submodel({
				slotId: "page",
				model: modelOf(c),
				view,
				viewInputs: { context },
				toParentMessage: (m) => m,
			}),
		).then(Str.replaceAll(' data-starting-style=""', ""))
		await expect(html).toMatchFileSnapshot(`__parity__/share-${name}.html`)
	})
})
