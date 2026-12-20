import { Component } from "effect/ui"

import { Array as Arr, Effect, Option } from "effect"
import { assert, describe, expect, it } from "vitest"
import { ReconnectOrgCollections } from "../../../app-requests"

import { ListMessage, OpenImportPicker } from "./messages"
import { BOARDS, entered, navigated, type Scene, run, toasted } from "./story-kit"
import { ImportDashboard } from "./writes"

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
})

describe("dashboards list write feedback", () => {
	it("a delete whose sync-back timed out says the tab is behind", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ListMessage.SucceededDelete({ sync: "Behind" }))
				expect(toasted(s)).toMatchObject({ type: "warning", title: "Saved, but this tab is behind" })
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
})
