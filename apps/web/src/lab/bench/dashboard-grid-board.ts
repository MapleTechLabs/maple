// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The native dashboard view over a generated `count`-widget board in edit mode, for the grid bench.
 * Layout writes land in a local board (so a drop stays where it fell) and are counted.
 */
import { DashboardDocument } from "@maple/domain/http"
import { Array as Arr, Effect, Result, Schema, Stream, SubscriptionRef } from "effect"
import { withLayouts } from "../../native/model/dashboards/kit/layout"
import { VIEW_DASHBOARD_ID, viewIslandFixturePage } from "../../native/pages/dashboards/view/fixtures"
import { ViewMessage } from "../../native/pages/dashboards/view/messages"
import { UpdateBoardLayouts } from "../../native/pages/dashboards/view/writes-more"
import { LiveDashboardBoard } from "../../native/queries/dashboard-view"
import type { LayoutWrites } from "./dashboard-grid-harness"

type Layout = Readonly<{ x: number; y: number; w: number; h: number }>
type Cell = Readonly<{ id: string; title: string; layout: Layout }>

/** Rows of stats, pairs of charts, a wide table, as real boards are shaped. */
const buildBoard = (count: number): ReadonlyArray<Cell> => {
	const band = (y: number) => Math.floor(y / 15) % 3
	const step = (cells: ReadonlyArray<Cell>, y: number): ReadonlyArray<Cell> => {
		if (cells.length >= count) return cells
		const row = (kind: string, xs: ReadonlyArray<number>, w: number, h: number) =>
			Arr.map(Arr.take(xs, count - cells.length), (x, index) => ({
				id: `${kind}-${cells.length + index}`,
				title: `${kind} ${cells.length + index}`,
				layout: { x, y, w, h },
			}))
		if (band(y) === 0) return step([...cells, ...row("stat", [0, 3, 6, 9], 3, 2)], y + 2)
		if (band(y) === 1) return step([...cells, ...row("chart", [0, 6], 6, 6)], y + 6)
		return step([...cells, ...row("table", [0], 12, 5)], y + 5)
	}
	return step([], 0)
}

/** Each tile carries real content (a heading and a list) standing in for a chart's DOM. */
const CONTENT = `## Checkout\n\n${Arr.join(
	Arr.map(Arr.range(1, 12), (n) => `- step ${n}: **p95** ${n * 7} ms`),
	"\n",
)}`

export const boardOf = (count: number): DashboardDocument =>
	Schema.decodeUnknownSync(DashboardDocument)({
		id: VIEW_DASHBOARD_ID,
		name: "Dashboard grid bench",
		timeRange: { type: "relative", value: "6h" },
		// Static tiles: nothing is fetched, so the bench measures the grid and not the warehouse.
		widgets: Arr.map(buildBoard(count), (cell) => ({
			id: cell.id,
			visualization: "markdown",
			dataSource: { kind: "static" },
			display: { title: cell.title, markdown: { content: CONTENT } },
			layout: cell.layout,
		})),
		createdAt: "2026-10-01T00:00:00.000Z",
		updatedAt: "2026-10-01T00:00:00.000Z",
		schemaVersion: 3,
	})

/** The bench's board and its write counter, shared by every remount of the page. */
export const makeBenchBoard = (count: number) => {
	const board = boardOf(count)
	const ref = Effect.runSync(SubscriptionRef.make(board))
	const writes = { count: 0, lastSize: 0 }
	const live = LiveDashboardBoard.toLayer(() =>
		Stream.map(SubscriptionRef.changes(ref), (document) => ({ _tag: "Document" as const, document })),
	)
	const layoutWrites = UpdateBoardLayouts.toLayer(({ generation, layouts }) =>
		Effect.gen(function* () {
			// The bench keeps the board's timestamp: nothing reads it.
			yield* SubscriptionRef.update(
				ref,
				(document) => withLayouts(document, layouts, document.updatedAt) ?? document,
			)
			writes.count++
			writes.lastSize = layouts.length
			return ViewMessage.CompletedLayoutWrite({ generation, result: Result.succeed("Synced" as const) })
		}),
	)
	const c = { document: board, answered: true, search: { mode: "edit" as const } }
	const page = viewIslandFixturePage(c, { live, layoutWrites })
	return {
		page,
		layoutWrites: (): LayoutWrites => ({ count: writes.count, lastSize: writes.lastSize }),
	}
}
