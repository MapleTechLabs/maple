/**
 * Writes one HTML file per page state into the directory given as the first argument, for
 * screenshots: `bun apps/internal/scripts/render-fixtures.ts /tmp/internal-pages`.
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Array as Arr, Console, Effect, Option } from "effect"
import {
	backfillingInventory,
	featureEmpty,
	featureWithOrgs,
	lastRunErrorInventory,
	neverCollectedInventory,
	populatedInventory,
} from "../src/ui/fixtures"
import { renderErrorPage, renderFeaturePage, renderInventoryPage, renderNotFoundPage } from "../src/ui/index"

const STATES: ReadonlyArray<readonly [string, Effect.Effect<string>]> = [
	["inventory-30d", renderInventoryPage(populatedInventory, { window: 30 })],
	["inventory-7d", renderInventoryPage(populatedInventory, { window: 7 })],
	["inventory-90d", renderInventoryPage(populatedInventory, { window: 90 })],
	["inventory-never-collected", renderInventoryPage(neverCollectedInventory, { window: 30 })],
	["inventory-backfilling", renderInventoryPage(backfillingInventory, { window: 30 })],
	["inventory-last-run-error", renderInventoryPage(lastRunErrorInventory, { window: 30 })],
	["feature-with-orgs", renderFeaturePage(featureWithOrgs)],
	["feature-empty", renderFeaturePage(featureEmpty)],
	["not-found", renderNotFoundPage()],
	["error", renderErrorPage(`D1 query failed: <b>timeout</b>`)],
]

const program = Option.match(Arr.get(process.argv, 2), {
	onNone: () => Console.error("Usage: bun apps/internal/scripts/render-fixtures.ts <output-dir>"),
	onSome: (dir) =>
		Effect.sync(() => mkdirSync(dir, { recursive: true })).pipe(
			Effect.andThen(
				Effect.forEach(STATES, ([name, page]) =>
					page.pipe(
						Effect.tap((html) =>
							Effect.sync(() => writeFileSync(join(dir, `${name}.html`), html)),
						),
						Effect.tap((html) => Console.log(`${name}.html ${html.length} bytes`)),
					),
				),
			),
		),
})

// runPromise rejects on failure, so a broken build exits non-zero.
void Effect.runPromise(program)
