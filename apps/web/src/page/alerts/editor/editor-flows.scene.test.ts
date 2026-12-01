import { OrgId } from "@maple/domain"
import { AlertFlowId } from "@maple/domain/http"
import { Array as Arr, Schema } from "effect"
import { expect as expectView, given, Mount, role, scene, text, withViewInputs } from "foldkit/scene"
import type { AlertFlowMode } from "@maple/domain/alert-flows"
import { SHADOW_MODE } from "../flows/shared/kinds"
import { describe, expect, test } from "vitest"
import { ResolveThemeColors, ThemeMessage } from "@maple/views/charts/theme-colors"
import type { PageContext } from "../../contract"
import { destinationRow, NOW, ORG, ruleId, ruleRow } from "../../kit/alert-test-rows"
import { init } from "./init"
import { Message } from "./message"
import type { Model } from "./model"
import { update } from "./update"
import { view as pageView } from "./view"

const orgId = Schema.decodeSync(OrgId)(ORG)
const withFlows: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC", hasAlertFlows: true }
const withoutFlows: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }
const themeResolved = () =>
	Mount.resolve(ResolveThemeColors, ThemeMessage.ResolvedThemeColors({ colors: {} }))

const opened = (context: PageContext, messages: ReadonlyArray<Message> = []) => {
	const run = (model: Model, list: ReadonlyArray<Message>) =>
		Arr.reduce(list, model, (current, message) => update(current, message, context).model)
	return run(init({ _tag: "AlertsCreate", search: { ruleId: ruleId(2) } }, context).model, [
		Message.GeneratedDraftId({ id: "6f1c2e3a-0000-4000-8000-000000000001" }),
		Message.CompletedReadClock({ nowMs: NOW }),
		Message.UpdatedDestinations({ orgId: ORG, rows: [destinationRow()] }),
		Message.UpdatedRules({ orgId: ORG, rows: [ruleRow(2)] }),
		Message.ClickedExpandCard({ card: "notify" }),
		...messages,
	])
}

const flowRef = (enabled: boolean, mode: AlertFlowMode = "live") => ({
	id: Schema.decodeSync(AlertFlowId)("0199a020-0000-7000-8000-000000000001"),
	name: "Checkout outage",
	enabled,
	mode,
	ruleIds: [ruleId(2)],
})
const loaded = (...flows: ReadonlyArray<ReturnType<typeof flowRef>>) => ({ _tag: "Loaded" as const, flows })

const sceneOf = (context: PageContext, _model: Model) =>
	({
		update: (m: Model, message: Message) => update(m, message, context),
		view: withViewInputs(pageView, { context })(),
	}) as const

describe("alert rule editor, alert flows", () => {
	test("Add steps under the Notify card opens a flow seeded with this rule", () => {
		const model = opened(withFlows)
		scene(
			sceneOf(withFlows, model),
			given(model),
			themeResolved(),
			expectView(text("Need to wait, correlate or investigate before notifying?")).toExist(),
			expectView(role("link", { name: "Add steps" })).toHaveAttr(
				"href",
				`/alerts/flows/new?fromRule=${ruleId(2)}`,
			),
		)
		// The editor asks for the flows only in the rollout.
		expect(
			Arr.map(init({ _tag: "AlertsCreate", search: {} }, withFlows).commands ?? [], (c) => c.name),
		).toContain("FetchAlertEditorRoutingFlows")
	})

	test("a rule an enabled flow reads shows Routed by in place of its notifications", () => {
		const routed = opened(withFlows, [
			Message.CompletedFetchRoutingFlows({ flows: loaded(flowRef(true)) }),
		])
		scene(
			sceneOf(withFlows, routed),
			given(routed),
			themeResolved(),
			expectView(role("link", { name: "Checkout outage" })).toExist(),
			expectView(text("Need to wait, correlate or investigate before notifying?")).not.toExist(),
		)
		// A disabled flow routes nothing: the rule keeps its own notifications.
		const off = opened(withFlows, [Message.CompletedFetchRoutingFlows({ flows: loaded(flowRef(false)) })])
		scene(
			sceneOf(withFlows, off),
			given(off),
			themeResolved(),
			expectView(role("link", { name: "Checkout outage" })).not.toExist(),
			expectView(role("link", { name: "Add steps" })).toExist(),
		)
		// A shadow flow only watches: the rule keeps its own notifications.
		const shadow = opened(withFlows, [
			Message.CompletedFetchRoutingFlows({ flows: loaded(flowRef(true, SHADOW_MODE)) }),
		])
		scene(
			sceneOf(withFlows, shadow),
			given(shadow),
			themeResolved(),
			expectView(role("link", { name: "Checkout outage" })).not.toExist(),
		)
		// Flows that could not be read: not "routed by none", a failure with a retry.
		const failed = opened(withFlows, [Message.CompletedFetchRoutingFlows({ flows: { _tag: "Failed" } })])
		scene(
			sceneOf(withFlows, failed),
			given(failed),
			themeResolved(),
			expectView(text(/Couldn't load alert flows/u)).toExist(),
		)
	})

	test("outside the alertFlows rollout the editor shows no flow entry point and reads no flows", () => {
		const model = opened(withoutFlows)
		scene(
			sceneOf(withoutFlows, model),
			given(model),
			themeResolved(),
			expectView(role("link", { name: "Add steps" })).not.toExist(),
		)
		expect(
			Arr.map(init({ _tag: "AlertsCreate", search: {} }, withoutFlows).commands ?? [], (c) => c.name),
		).not.toContain("FetchAlertEditorRoutingFlows")
	})
})
