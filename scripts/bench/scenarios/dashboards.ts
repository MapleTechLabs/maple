/**
 * Dashboards with big data: boards of 20, 50 and 200 query tiles, and a 20-tile board whose charts
 * carry 10k points x 10 series and whose tables carry 500 rows. Per board: time to the first tile
 * and to every on-screen tile painted, heap, scrolling through to the last tile (frames, time to all
 * tiles painted), Reload (refetch and redraw), then a tile drag and a tile resize in edit mode.
 */
import type { Page } from "playwright-core"
import { boardDocument } from "../lib/boards"
import type { FixtureProfile } from "../lib/fixtures"
import { cdpMetrics } from "../lib/browser"
import { dragFrames, heapMb, mainThreadSince, scrollFrames, settle, timeOrigin } from "../lib/measure"
import {
	clickButton,
	registerDashboard,
	withPage,
	type Scenario,
	type ScenarioContext,
} from "../lib/scenario"

interface BoardCase {
	readonly name: string
	readonly tiles: number
	readonly tableRows: number
	readonly profile: Partial<FixtureProfile>
}

const BOARDS: ReadonlyArray<BoardCase> = [
	{ name: "board 20 tiles", tiles: 20, tableRows: 50, profile: { seriesCount: 8, tableRows: 50 } },
	{ name: "board 50 tiles", tiles: 50, tableRows: 50, profile: { seriesCount: 8, tableRows: 50 } },
	{ name: "board 200 tiles", tiles: 200, tableRows: 50, profile: { seriesCount: 8, tableRows: 50 } },
	{
		name: "board 20 tiles, 10k points x 10 series, 500-row tables",
		tiles: 20,
		tableRows: 500,
		profile: { seriesCount: 10, pointsPerSeries: 10_000, tableRows: 500 },
	},
]

/**
 * Tile counts in the page: on the page, painted (no skeleton left and something drawn), and
 * painted among those intersecting the viewport. Shared by both builds: `data-grid-item` is the
 * grid cell in both, skeletons carry `data-slot="skeleton*"` or a `*skeleton*` class in both kits.
 */
const tileState = (page: Page) =>
	page.evaluate(() => {
		const tiles = Array.from(document.querySelectorAll<HTMLElement>("[data-grid-item]"))
		const isPainted = (tile: HTMLElement) =>
			tile.querySelector("[data-slot^='skeleton'], [class*='skeleton']") === null &&
			tile.querySelector("canvas, svg path, tr, [data-chart-plot]") !== null
		const inView = (tile: HTMLElement) => {
			const box = tile.getBoundingClientRect()
			return box.bottom > 0 && box.top < innerHeight
		}
		const visible = tiles.filter(inView)
		return {
			tiles: tiles.length,
			painted: tiles.filter(isPainted).length,
			visible: visible.length,
			visiblePainted: visible.filter(isPainted).length,
			at: performance.now(),
		}
	})

type TileState = Awaited<ReturnType<typeof tileState>>

const pollTiles = async (
	page: Page,
	done: (state: TileState) => boolean,
	timeoutMs = 60_000,
): Promise<TileState> => {
	const deadline = Date.now() + timeoutMs
	for (;;) {
		const state = await tileState(page)
		if (done(state) || Date.now() > deadline) return state
		await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)))
	}
}

const runBoard = (context: ScenarioContext, board: BoardCase) =>
	withPage(context, board.name, board.profile, async (bench) => {
		const id = `dash_b${board.tiles}_${board.tableRows}`
		registerDashboard(id, boardDocument({ id, tiles: board.tiles, tableRows: board.tableRows }))
		const { page } = bench
		const cdpBefore = await cdpMetrics(bench.cdp)
		await page.goto(`${context.webUrl}/dashboards/${id}`)
		const firstTile = await pollTiles(page, (state) => state.painted >= 1)
		const onScreen = await pollTiles(
			page,
			(state) => state.visible > 0 && state.visiblePainted >= state.visible,
		)
		const loaded = await settle(page)
		const loadMain = await mainThreadSince(bench, 0, loaded.paintedAt, cdpBefore)
		context.record(`${board.name} / load`, {
			firstTileMs: firstTile.at,
			visibleTilesMs: onScreen.at,
			settledMs: loaded.settledAt,
			tilesOnPage: onScreen.tiles,
			...loadMain,
			heapMb: await heapMb(page),
		})

		// Scroll to the last tile; every tile must end painted.
		const scrollStart = await page.evaluate(() => performance.now())
		const scroll = await scrollFrames(
			bench,
			{ x: 900, y: 500 },
			Math.max(10, Math.ceil(board.tiles / 4)),
			600,
		)
		const all = await pollTiles(page, (state) => state.painted >= state.tiles)
		context.record(`${board.name} / scroll through`, {
			...scroll,
			allTilesMs: all.at - scrollStart,
			tilesPainted: all.painted,
			heapMb: await heapMb(page),
		})
		await page.mouse.wheel(0, -1_000_000)
		await settle(page)

		// Reload: every tile refetches and redraws.
		const reloadBefore = await cdpMetrics(bench.cdp)
		const reloadAt = (await clickButton(bench, "Reload")) - (await timeOrigin(page))
		const redrawn = await pollTiles(
			page,
			(state) => state.visible > 0 && state.visiblePainted >= state.visible,
		)
		const reloaded = await settle(page)
		context.record(`${board.name} / refresh`, {
			visibleTilesMs: redrawn.at - reloadAt,
			settledMs: reloaded.settledAt - reloadAt,
			...(await mainThreadSince(bench, reloadAt, reloaded.paintedAt, reloadBefore)),
		})

		// Edit mode: drag the first tile across the board, then resize the first chart.
		await clickButton(bench, "Edit")
		await page.waitForSelector("[data-grid-item] .widget-drag-handle", { timeout: 15_000 })
		await settle(page)
		const grip = await page
			.locator("[data-grid-item] .widget-drag-handle")
			.first()
			.boundingBox({ timeout: 5000 })
			.catch(() => null)
		if (grip !== null) {
			const from = { x: grip.x + grip.width / 2, y: grip.y + grip.height / 2 }
			context.record(
				`${board.name} / drag tile`,
				await dragFrames(bench, from, { x: from.x + 600, y: from.y + 350 }, 60),
			)
		}
		// A drop saves the layout, and the save waits for its Electric txid, which the stub never
		// sends: the page then turns editing off. Open the board in edit mode again for the resize.
		await page.goto(`${context.webUrl}/dashboards/${id}?mode=edit`)
		await page.waitForSelector("[data-grid-item] [data-grid-resize-handle]", {
			timeout: 30_000,
			state: "attached",
		})
		await pollTiles(page, (state) => state.visible > 0 && state.visiblePainted >= state.visible)
		await settle(page)
		// The first chart (w4): hover it so its resize corner shows, then drag the corner.
		const chart = page.locator("[data-grid-item='w4']")
		await chart.hover({ timeout: 5000 }).catch(() => undefined)
		const corner = await chart
			.locator("[data-grid-resize-handle]")
			.first()
			.boundingBox({ timeout: 5000 })
			.catch(() => null)
		if (corner === null)
			console.error(
				`  ! ${context.side} ${board.name}: no resize handle on the first chart; resize skipped`,
			)
		if (corner !== null) {
			const from = { x: corner.x + corner.width / 2, y: corner.y + corner.height / 2 }
			context.record(
				`${board.name} / resize tile`,
				await dragFrames(bench, from, { x: from.x + 250, y: from.y + 200 }, 40),
			)
		}
	})

export const dashboards: Scenario = {
	name: "dashboards",
	description:
		"Boards of 20/50/200 query tiles and a big-series board: load, heap, scroll, refresh, drag, resize.",
	parity: "The same generated DashboardDocument (lib/boards.ts, decoded against the domain schema) on the stubbed Electric `dashboards` shape for both builds; every tile's query is answered by the same generator; the gestures use the shared grid markers (`data-grid-item`, `.widget-drag-handle`, `data-grid-resize-handle`).",
	run: async (context) => {
		for (const board of BOARDS) await runBoard(context, board)
	},
}
