import { Number as N, Array as Arr, Effect, Option, Stream } from "effect"

export const PER_PAGE = 100
// Paginate effectively to the end (up to 100k items) while still bounding a
// pathological loop. Hitting this cap is logged — truncation is never silent.
export const MAX_PAGES = 1000

/**
 * Pages 1..maxPages in order until a page comes back shorter than PER_PAGE.
 * `truncated` means the cap was hit on a full page, so more may remain.
 */
export const collectPages = <A, E, R>(
	maxPages: number,
	fetchPage: (page: number) => Effect.Effect<ReadonlyArray<A>, E, R>,
) =>
	Stream.paginate(1, (page: number) =>
		fetchPage(page).pipe(
			Effect.map((items) => {
				const full = items.length >= PER_PAGE
				return [
					[{ items, full }],
					full && page < maxPages ? Option.some(N.increment(page)) : Option.none<number>(),
				] as const
			}),
		),
	).pipe(
		Stream.runCollect,
		Effect.map((pages) => ({
			items: Arr.flatMap(pages, (page) => page.items),
			truncated: pages.at(-1)?.full === true,
		})),
	)
