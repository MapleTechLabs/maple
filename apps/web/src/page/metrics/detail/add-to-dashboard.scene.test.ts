import { Result, Array as Arr } from "effect"
import { expect as expectView, given, Mount, role, scene, withViewInputs } from "foldkit/scene"
import { describe, expect, test } from "vitest"
import * as Animation from "@foldkit/ui/animation"
import { toLoadFailure } from "@maple/views/data/load-failure"
import * as Dialog from "@maple/views/ui/dialog"
import * as AddToDashboard from "./add-to-dashboard"

const draft = null
const timeRange = { type: "relative" as const, value: "7d" }
const context = { orgId: "org_acme", draft, declaredUnit: "", timeRange }
const names = (commands: ReadonlyArray<{ readonly name: string }> | undefined) =>
	Arr.map(commands ?? [], ({ name }) => name)

const cpu = {
	id: "q1",
	name: "A",
	dataSource: "metrics" as const,
	aggregation: "avg",
	metricName: "cpu",
}

describe("add to dashboard", () => {
	test("a blank name creates nothing", () => {
		const model = { ...AddToDashboard.init(), newName: "   " }
		expect(
			names(AddToDashboard.update(model, AddToDashboard.Message.ClickedCreate(), context).commands),
		).toEqual([])
	})

	test("dashboards synced for another org are dropped", () => {
		const updated = AddToDashboard.update(
			AddToDashboard.init(),
			AddToDashboard.Message.UpdatedDashboards({
				orgId: "org_other",
				dashboards: [{ id: "d1", name: "A", widgetCount: 0 }],
			}),
			context,
		)
		expect(updated.model.dashboards).toEqual([])
	})

	test("a widget that landed closes the dialog and opens its dashboard", () => {
		const added = AddToDashboard.update(
			{ ...AddToDashboard.init(), busy: AddToDashboard.Busy.Creating() },
			AddToDashboard.Message.CompletedCreateDashboard({ result: Result.succeed("dash_1") }),
			context,
		)
		expect(added.outMessage).toEqual(
			AddToDashboard.OutMessage.OpenedDashboard({ dashboardId: "dash_1", isBehind: false }),
		)
		expect(added.model.busy._tag).toBe("Idle")
	})

	test("a second pick while the first add is in flight adds and navigates once", () => {
		const withDraft = {
			orgId: "org_acme",
			declaredUnit: "",
			timeRange,
			draft: {
				id: "q1",
				name: "A",
				dataSource: "metrics" as const,
				aggregation: "avg",
				metricName: "cpu",
			},
		}
		const pick = (dashboardId: string) => AddToDashboard.Message.ClickedDashboard({ dashboardId })
		const first = AddToDashboard.update(AddToDashboard.init(), pick("dash_1"), withDraft)
		expect(names(first.commands)).toEqual(["AddMetricWidgetToDashboard"])
		expect(names(AddToDashboard.update(first.model, pick("dash_1"), withDraft).commands)).toEqual([])
		expect(names(AddToDashboard.update(first.model, pick("dash_2"), withDraft).commands)).toEqual([])
		const done = (dashboardId: string) =>
			AddToDashboard.Message.CompletedAddWidget({ dashboardId, result: Result.succeed("Synced") })
		expect(AddToDashboard.update(first.model, done("dash_2"), withDraft).outMessage).toBeUndefined()
		const landed = AddToDashboard.update(first.model, done("dash_1"), withDraft)
		expect(landed.outMessage).toEqual(
			AddToDashboard.OutMessage.OpenedDashboard({ dashboardId: "dash_1", isBehind: false }),
		)
		expect(AddToDashboard.update(landed.model, done("dash_1"), withDraft).outMessage).toBeUndefined()
	})

	test("a failed create keeps the dialog open with the error", () => {
		const failed = AddToDashboard.update(
			{ ...AddToDashboard.init(), busy: AddToDashboard.Busy.Creating() },
			AddToDashboard.Message.CompletedCreateDashboard({
				result: Result.fail(toLoadFailure(new Error("boom"))),
			}),
			context,
		)
		expect(failed.outMessage).toBeUndefined()
		expect(failed.model.error?.title).toBe("Couldn't create dashboard")
	})

	test("a new dashboard opens on the explorer's window, an absolute one included", () => {
		expect(AddToDashboard.explorerTimeRangeOf({ timePreset: "7d" }, "24h")).toEqual(timeRange)
		expect(AddToDashboard.explorerTimeRangeOf({}, "24h")).toEqual({ type: "relative", value: "24h" })
		expect(AddToDashboard.explorerTimeRangeOf({ timePreset: "bogus" }, "24h")).toEqual({
			type: "relative",
			value: "24h",
		})
		expect(
			AddToDashboard.explorerTimeRangeOf(
				{ startTime: "2026-10-01T00:00:00.000Z", endTime: "2026-10-02T00:00:00.000Z" },
				"24h",
			).type,
		).toBe("absolute")
		const created = AddToDashboard.update(
			{ ...AddToDashboard.init(), newName: "Latency" },
			AddToDashboard.Message.ClickedCreate(),
			{ ...context, draft: cpu },
		)
		expect(created.commands?.[0]?.args).toMatchObject({ timeRange })
	})

	test("the widget carries the unit inferred from the metric", () => {
		const latency = { ...cpu, metricName: "http.server.duration" }
		expect(AddToDashboard.widgetOf(latency, "", "q").display).toMatchObject({ unit: "duration_ms" })
	})

	test("the widget takes the metric's declared unit when the aggregation keeps it", () => {
		const lag = { ...cpu, metricName: "process.runtime.nodejs.eventloop.lag" }
		expect(AddToDashboard.widgetOf(lag, "ms", "q").display).toMatchObject({ unit: "duration_ms" })
		expect(AddToDashboard.widgetOf({ ...lag, aggregation: "max" }, "By", "q").display).toMatchObject({
			unit: "bytes",
		})
	})

	test("a percentile is in the metric's declared unit", () => {
		const latency = { ...cpu, metricName: "http.server.duration", aggregation: "p95" }
		expect(AddToDashboard.widgetOf(latency, "s", "q").display).toMatchObject({ unit: "duration_s" })
	})

	test("a count of a declared-unit metric falls back to the inferred unit", () => {
		const lag = { ...cpu, metricName: "process.runtime.nodejs.eventloop.lag", aggregation: "count" }
		expect(AddToDashboard.widgetOf(lag, "ms", "q").display).toMatchObject({ unit: "number" })
	})

	test("the declared unit reaches the add command", () => {
		const picked = AddToDashboard.update(
			AddToDashboard.init(),
			AddToDashboard.Message.ClickedDashboard({ dashboardId: "dash_1" }),
			{ ...context, draft: cpu, declaredUnit: "ms" },
		)
		expect(picked.commands?.[0]?.args).toMatchObject({ declaredUnit: "ms" })
	})

	test("picking a dashboard after a failure clears the old error", () => {
		const failed = {
			...AddToDashboard.init(),
			error: { title: "Couldn't add widget", failure: toLoadFailure(new Error("boom")) },
		}
		const picked = AddToDashboard.update(
			failed,
			AddToDashboard.Message.ClickedDashboard({ dashboardId: "dash_1" }),
			{ ...context, draft: cpu },
		)
		expect(picked.model.error).toBeNull()
	})

	test("a failed add stays in the dialog with its error instead of navigating", () => {
		const adding = {
			...AddToDashboard.init(),
			busy: AddToDashboard.Busy.Adding({ dashboardId: "dash_1" }),
		}
		const failed = AddToDashboard.update(
			adding,
			AddToDashboard.Message.CompletedAddWidget({
				dashboardId: "dash_1",
				result: Result.fail(toLoadFailure(new Error("write rejected"))),
			}),
			context,
		)
		expect(failed.outMessage).toBeUndefined()
		expect(failed.model.error?.title).toBe("Couldn't add widget")
	})

	test("Escape while an add or create is in flight keeps the dialog, so its answer lands where the person is", () => {
		const opened = AddToDashboard.open(AddToDashboard.init()).model
		const picked = AddToDashboard.update(
			opened,
			AddToDashboard.Message.ClickedDashboard({ dashboardId: "dash_1" }),
			{ ...context, draft: cpu },
		).model
		const escaped = AddToDashboard.update(
			picked,
			AddToDashboard.Message.GotDialogMessage({ message: Dialog.Message.PressedEscape() }),
			context,
		).model
		expect(escaped.dialog.isOpen).toBe(true)
		const creating = { ...opened, busy: AddToDashboard.Busy.Creating() }
		const outside = AddToDashboard.update(
			creating,
			AddToDashboard.Message.GotDialogMessage({ message: Dialog.Message.ClickedClose() }),
			context,
		).model
		expect(outside.dialog.isOpen).toBe(true)
	})

	test("a pick before the open transition settles still lets the dialog finish opening", () => {
		const opened = AddToDashboard.open(AddToDashboard.init()).model
		expect(opened.dialog.animation.transitionState).toBe("EnterStart")
		const picked = AddToDashboard.update(
			opened,
			AddToDashboard.Message.ClickedDashboard({ dashboardId: "dash_1" }),
			{ ...context, draft: cpu },
		).model
		const painted = AddToDashboard.update(
			picked,
			AddToDashboard.Message.GotDialogMessage({
				message: Dialog.Message.GotAnimationMessage({
					message: Animation.Message.CompletedWaitForPaint({
						generation: opened.dialog.animation.transitionGeneration,
					}),
				}),
			}),
			context,
		).model
		expect(painted.dialog.animation.transitionState).toBe("EnterAnimating")
	})

	test("a create answer with no create in flight does not navigate", () => {
		const settled = AddToDashboard.update(
			AddToDashboard.init(),
			AddToDashboard.Message.CompletedCreateDashboard({ result: Result.succeed("dash_1") }),
			context,
		)
		expect(settled.outMessage).toBeUndefined()
	})

	test("while an add is out the rows and Create are disabled and the picked row shows it is loading", () => {
		const listed = {
			...AddToDashboard.open(AddToDashboard.init()).model,
			newName: "Latency",
			dashboards: [
				{ id: "dash_1", name: "Checkout", widgetCount: 2 },
				{ id: "dash_2", name: "Payments", widgetCount: 0 },
			],
		}
		const update = (model: AddToDashboard.Model, message: AddToDashboard.Message) =>
			AddToDashboard.update(model, message, { ...context, draft: cpu })
		const view = withViewInputs(AddToDashboard.view, { metricName: "cpu" })()
		const dialogMounted = Mount.resolve(Dialog.MountDialog, Dialog.Message.CompletedMountDialog())
		const adding = { ...listed, busy: AddToDashboard.Busy.Adding({ dashboardId: "dash_1" }) }
		scene(
			{ update, view },
			given(adding),
			dialogMounted,
			expectView(role("button", { name: /Checkout/u })).toBeDisabled(),
			expectView(role("button", { name: /Payments/u })).toBeDisabled(),
			expectView(role("button", { name: "Create & add" })).toBeDisabled(),
			expectView(role("status", { name: "Loading" })).toExist(),
		)
		scene(
			{ update, view },
			given({ ...listed, busy: AddToDashboard.Busy.Creating() }),
			dialogMounted,
			expectView(role("button", { name: /Checkout/u })).toBeDisabled(),
			expectView(role("button", { name: /Create & add/u })).toBeDisabled(),
		)
		scene(
			{ update, view },
			given(listed),
			dialogMounted,
			expectView(role("button", { name: /Checkout/u })).not.toBeDisabled(),
			expectView(role("status", { name: "Loading" })).not.toExist(),
		)
	})
})
