import {
	type BuildingType,
	IsoDateTimeString,
	type ServiceBuilding,
	serviceBuildingId,
	type WorldCell,
	WorldConflictError,
	WorldEntityRecord,
} from "@maple/domain/http"
import { Array as Arr } from "effect"
import { describe, expect, test } from "vitest"
import {
	applyEdit,
	canUndo,
	type EditCommand,
	initialEdits,
	optimisticEntities,
	outstandingOps,
	reconcile,
	settleBatch,
	undo,
	type WorldEdits,
} from "./edits"

const building = (nodeId: string, cell: WorldCell, type: BuildingType | null = null): ServiceBuilding => ({
	_tag: "ServiceBuilding",
	nodeId,
	cell,
	rotation: 0,
	building: type,
})

const record = (entity: ServiceBuilding, revision: number) =>
	new WorldEntityRecord({
		id: serviceBuildingId(entity.nodeId),
		entity,
		revision,
		updatedAt: IsoDateTimeString.make("2026-11-07T00:00:00.000Z"),
		updatedBy: null,
	})

const run = (state: WorldEdits, ...commands: ReadonlyArray<EditCommand>) =>
	Arr.reduce(commands, state, (current, command) => applyEdit(current, command).state)

const STORED = record(building("api", { x: 2, z: 2 }), 4)
const start = () => initialEdits([STORED])

describe("applyEdit", () => {
	test("reset all removes every building", () => {
		const placed = run(start(), { _tag: "MoveBuilding", nodeId: "pg", cell: { x: 0, z: 9 } })
		const { state, ops } = applyEdit(placed, { _tag: "ResetAll" })
		expect(optimisticEntities(state)).toEqual([])
		expect(ops).toEqual([
			{ _tag: "Remove", id: STORED.id, expectedRevision: 4 },
			{ _tag: "Remove", id: serviceBuildingId("pg"), expectedRevision: null },
		])
	})
})

test("outstandingOps and reconcile", () => {
	{
		// on a conflict the server's current rows replace the local ones; other edits stay outstanding
		const theirs = record(building("api", { x: -3, z: 0 }, "tank"), 6)
		const mine = run(
			start(),
			{ _tag: "MoveBuilding", nodeId: "api", cell: { x: 5, z: 5 } },
			{ _tag: "MoveBuilding", nodeId: "pg", cell: { x: 20, z: 0 } },
		)
		const settled = reconcile(mine, {
			_tag: "Conflicted",
			conflict: new WorldConflictError({ message: "stale", ids: [STORED.id], current: [theirs] }),
		})
		expect.soft(optimisticEntities(settled)).toContainEqual({ id: STORED.id, entity: theirs.entity })
		expect.soft(outstandingOps(settled)).toEqual([
			{
				_tag: "Put",
				id: serviceBuildingId("pg"),
				entity: building("pg", { x: 20, z: 0 }),
				expectedRevision: null,
			},
		])
	}
	{
		// a replay confirms the committed removal but respects a teammate's competing edit
		const sent = run(
			start(),
			{ _tag: "ResetBuilding", nodeId: "api" },
			{ _tag: "MoveBuilding", nodeId: "pg", cell: { x: 8, z: 0 } },
		)
		const later = run(sent, { _tag: "MoveBuilding", nodeId: "api", cell: { x: 7, z: 0 } })
		const theirs = record(building("pg", { x: 10, z: 0 }), 2)
		const settled = settleBatch(
			later,
			{
				_tag: "Conflicted",
				conflict: new WorldConflictError({
					message: "changed",
					ids: [STORED.id, theirs.id],
					current: [theirs],
				}),
			},
			outstandingOps(sent),
		)
		expect.soft(settled.conflicted).toBe(true)
		expect.soft(settled.state.local.get(theirs.id)).toEqual(theirs.entity)
		expect.soft(canUndo(settled.state)).toBe(false)
		expect.soft(outstandingOps(settled.state)).toEqual([
			{
				_tag: "Put",
				id: STORED.id,
				entity: building("api", { x: 7, z: 0 }),
				expectedRevision: null,
			},
		])
	}
	{
		// a matching value several revisions later is still a competing edit
		const sent = run(start(), { _tag: "MoveBuilding", nodeId: "api", cell: { x: 5, z: 5 } })
		const later = undo(sent).state
		const theirs = record(building("api", { x: 5, z: 5 }), 7)
		const settled = settleBatch(
			later,
			{
				_tag: "Conflicted",
				conflict: new WorldConflictError({ message: "changed", ids: [STORED.id], current: [theirs] }),
			},
			outstandingOps(sent),
		)
		expect.soft(settled.conflicted).toBe(true)
		expect.soft(outstandingOps(settled.state)).toEqual([])
	}
	{
		// after a conflict, undo cannot bring back what a teammate replaced
		const theirs = record(building("api", { x: -3, z: 0 }, "tank"), 6)
		const mine = run(start(), { _tag: "MoveBuilding", nodeId: "api", cell: { x: 5, z: 5 } })
		const settled = reconcile(mine, {
			_tag: "Conflicted",
			conflict: new WorldConflictError({ message: "stale", ids: [STORED.id], current: [theirs] }),
		})
		expect.soft(canUndo(settled)).toBe(false)
		expect.soft(undo(settled).ops).toEqual([])
	}
	{
		// a conflict on a row someone deleted drops it locally
		const mine = run(start(), { _tag: "MoveBuilding", nodeId: "api", cell: { x: 5, z: 5 } })
		const settled = reconcile(mine, {
			_tag: "Conflicted",
			conflict: new WorldConflictError({ message: "gone", ids: [STORED.id], current: [] }),
		})
		expect.soft(optimisticEntities(settled)).toEqual([])
		expect.soft(outstandingOps(settled)).toEqual([])
	}
})
