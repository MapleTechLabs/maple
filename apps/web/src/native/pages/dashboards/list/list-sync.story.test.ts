// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option } from "effect"
import { assert, describe, expect, it } from "vitest"
import { ReconnectOrgCollections } from "../../../app-requests"
import { isReadOnly } from "./def"
import { ListMessage, OpenImportPicker } from "./messages"
import { BOARDS, entered, navigated, type Scene, run, toasted } from "./story-kit"
import { CreateDashboard, ImportDashboard } from "./writes"

const UNREACHABLE = { message: "Failed to fetch", isRejected: false }
const REFUSED = { message: "A dashboard with this name already exists", isRejected: true }

const snapshotArgs = (s: Scene) =>
	Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === "snapshot"))?.args

const imported = (fields: Partial<Parameters<typeof ListMessage.SucceededImport>[0]["created"]>) => ({
	id: "dash_new",
	name: "Node overview",
	importedFrom: null,
	warnings: [],
	stats: null,
	...fields,
})

describe("dashboards list when live sync is down", () => {
	it("no live answer in time reads the snapshot and reconnects", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ rows: null })
				expect(snapshotArgs(s)).toBeUndefined()
				s.loaded("live", { _tag: "Unavailable" })
				s.expectExact(ReconnectOrgCollections).resolve(ReconnectOrgCollections, Component.noop)
				assert.isTrue(s.model.isSnapshotRequested)
				expect(snapshotArgs(s)).toEqual({ orgId: "org_story", attempt: 0 })
				s.loaded("snapshot", BOARDS)
				// The snapshot is read-only: Create starts nothing.
				s.send(ListMessage.ClickedCreate()).expectNone()
			}),
		))

	it("Sync again after a failed snapshot waits on the live list afresh", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ rows: null })
				s.loaded("live", { _tag: "Unavailable" })
				s.resolve(ReconnectOrgCollections, Component.noop)
				s.loadFailed("snapshot", toLoadFailure(new Error("down")))
				s.send(ListMessage.ClickedRetrySync()).expectExact(ReconnectOrgCollections)
				s.resolve(ReconnectOrgCollections, Component.noop)
				assert.isFalse(s.model.isSnapshotRequested)
				assert.strictEqual(s.model.syncAttempt, 1)
				s.keepPending("live")
			}),
		))
})

describe("dashboards list write feedback", () => {
	it("a failed create raises the banner without a toast", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ListMessage.ClickedCreate()).resolve(
					CreateDashboard,
					ListMessage.FailedWrite({ failure: UNREACHABLE }),
				)
				s.expectNone()
				assert.strictEqual(s.model.persistenceError, "Failed to fetch")
				assert.isFalse(s.model.isCreating)
			}),
		))

	it("a failed write while the list is still loading reads the snapshot instead of waiting", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ rows: null })
				s.send(ListMessage.FailedWrite({ failure: UNREACHABLE })).expectNone()
				assert.isTrue(s.model.isSnapshotRequested)
				s.keepPending("snapshot")
			}),
		))

	it("a refused write toasts and leaves the list writable", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ListMessage.ClickedCreate()).resolve(
					CreateDashboard,
					ListMessage.FailedWrite({ failure: REFUSED }),
				)
				expect(toasted(s)).toEqual({ type: "error", title: REFUSED.message, description: "" })
				assert.isNull(s.model.persistenceError)
				s.send(ListMessage.ClickedCreate()).expectExact(CreateDashboard)
				s.resolve(CreateDashboard, ListMessage.SucceededCreate({ id: "dash_new" }))
				navigated(s)
			}),
		))

	it("a delete whose sync-back timed out says the tab is behind", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ListMessage.SucceededDelete({ sync: "Behind" }))
				expect(toasted(s)).toMatchObject({ type: "warning", title: "Saved, but this tab is behind" })
			}),
		))

	it("Sync again turns writes back on after a failed write; so does the next live answer", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ListMessage.FailedWrite({ failure: UNREACHABLE }))
				assert.isTrue(isReadOnly(s.model, s.queries))
				s.send(ListMessage.ClickedRetrySync()).resolve(ReconnectOrgCollections, Component.noop)
				assert.isFalse(isReadOnly(s.model, s.queries))
				s.send(ListMessage.FailedWrite({ failure: UNREACHABLE }))
				s.send(ListMessage.ChangedLive({ isUnavailable: false }))
				assert.isFalse(isReadOnly(s.model, s.queries))
			}),
		))

	it("a failed export is reported", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ListMessage.FailedExport({ message: "Dashboard sync was not confirmed" }))
				expect(toasted(s)).toMatchObject({ type: "error", title: "Dashboard sync was not confirmed" })
				s.send(ListMessage.ExportedDashboard()).expectNone()
			}),
		))
})

describe("dashboards list import", () => {
	it("Import opens the picker and a picked file is imported", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ListMessage.ClickedImport())
					.expectExact(OpenImportPicker)
					.resolve(OpenImportPicker, Component.noop)
				const file = new File(["{}"], "board.json", { type: "application/json" })
				s.send(ListMessage.ChoseImportFile({ files: [file] })).expectExact(ImportDashboard)
				s.resolve(ImportDashboard, ListMessage.SucceededImport({ created: imported({}) }))
				expect(navigated(s)).toMatchObject({
					url: "/dashboards/dash_new",
					toast: { title: 'Dashboard "Node overview" imported' },
				})
			}),
		))

	it("a Perses import with warnings follows the success toast with the first three", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(
					ListMessage.SucceededImport({
						created: imported({ importedFrom: "perses", warnings: ["a", "b", "c", "d"] }),
					}),
				)
				expect(navigated(s)).toMatchObject({
					followUpToast: {
						type: "warning",
						title: "Imported with 4 warnings",
						description: "a\nb\nc\n+1 more",
					},
				})
			}),
		))

	it("a Grafana import with warnings stays on the list and reports them; Open dashboard opens it", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(
					ListMessage.SucceededImport({
						created: imported({
							id: "dash_grafana",
							importedFrom: "grafana",
							warnings: ["Loki panel became a note"],
							stats: { panels: 7, converted: 6 },
						}),
					}),
				).expectNone()
				assert.isTrue(s.model.isImportReportOpen)
				assert.strictEqual(s.model.importReport?.converted, 6)
				s.send(ListMessage.ClickedOpenImportedDashboard())
				assert.deepStrictEqual(navigated(s), { url: "/dashboards/dash_grafana", isReplace: false })
				assert.isFalse(s.model.isImportReportOpen)
			}),
		))

	it("a clean Grafana import opens the dashboard with a toast naming Grafana", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(
					ListMessage.SucceededImport({
						created: imported({ importedFrom: "grafana", stats: { panels: 3, converted: 3 } }),
					}),
				)
				expect(navigated(s)).toMatchObject({
					toast: { title: 'Dashboard "Node overview" imported from Grafana' },
				})
			}),
		))

	it("a failed import toasts its reason", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ListMessage.FailedImport({ message: "Not a dashboard file" }))
				expect(toasted(s)).toMatchObject({ type: "error", title: "Not a dashboard file" })
			}),
		))
})
