import { Schema, Array as Arr, String as Str, Order } from "effect"

// The click-to-sort state as Model data, and the comparator.

export const SortDir = Schema.Literals(["asc", "desc"])

export type SortDir = typeof SortDir.Type

/** The sorted column (`null` = source order) and its direction. */
export const SortState = Schema.Struct({ key: Schema.NullOr(Schema.String), dir: SortDir })

export type SortState = typeof SortState.Type

/** `SortState` over a table's own key schema. */
export const sortStateOf = <K extends Schema.Top>(key: K) =>
	Schema.Struct({ key: Schema.NullOr(key), dir: SortDir })

export type Sort<K = string> = Readonly<{ key: K | null; dir: SortDir }>

/** A sortable cell value; a missing one sorts as text. */
export type SortValue = number | string | undefined

/** Same key flips the direction (then back to source order when resettable); a new key starts asc for names, desc otherwise. */
export const nextSort = <K>(
	sort: Sort<K>,
	key: K,
	options: Readonly<{ stringKeys?: ReadonlyArray<K>; resettable?: boolean }> = {},
): Sort<K> => {
	const firstDir = options.stringKeys?.includes(key) === true ? "asc" : "desc"
	if (key !== sort.key) return { key, dir: firstDir }
	if (sort.dir !== firstDir && options.resettable === true) return { key: null, dir: sort.dir }
	return { key, dir: sort.dir === "asc" ? "desc" : "asc" }
}

/** A string a number reads from, not blank. */
export const isNumericString = (value: unknown): value is string =>
	typeof value === "string" && Str.trim(value) !== "" && Number.isFinite(Number(value))

/** `compareValues`: numeric when both sides are numbers (or numeric strings), else text. */
const compareValues = (a: unknown, b: unknown, dir: SortDir): number => {
	const numeric =
		(typeof a === "number" && typeof b === "number") || (isNumericString(a) && isNumericString(b))
	if (numeric) {
		const an = Number(a)
		const bn = Number(b)
		const cmp = an < bn ? -1 : an > bn ? 1 : 0
		return dir === "asc" ? cmp : -cmp
	}
	const as = String(a)
	const bs = String(b)
	return dir === "asc" ? Str.localeCompare(bs)(as) : Str.localeCompare(as)(bs)
}

/** A URL-held sort after a header click: the active column flips, another starts descending, and the default order leaves the URL. */
export const urlSortPatch = <K extends string>(
	current: Readonly<{ sortBy: K; sortDir: SortDir }>,
	key: K,
	defaults: Readonly<{ sortBy: K; sortDir: SortDir }>,
): Readonly<{ sortBy: K | undefined; sortDir: SortDir | undefined }> => {
	const sortDir: SortDir = key === current.sortBy && current.sortDir === "desc" ? "asc" : "desc"
	return key === defaults.sortBy && sortDir === defaults.sortDir
		? { sortBy: undefined, sortDir: undefined }
		: { sortBy: key, sortDir }
}

type UrlSort<K extends string> = Readonly<{ sortBy?: K | undefined; sortDir?: SortDir | undefined }>

/** The order a list's URL holds, `defaults` when it holds none. */
export const sortFromUrl = <K extends string, D extends string = K>(
	search: UrlSort<K>,
	defaults: Sort<D>,
): Sort<K | D> =>
	search.sortBy === undefined ? defaults : { key: search.sortBy, dir: search.sortDir ?? "desc" }

/** The URL's order after a header click, by `nextSort`; the default order leaves the URL. */
export const clickedUrlSort = <K extends string>(
	sort: Sort,
	key: K,
	defaults: Sort,
	options?: Parameters<typeof nextSort<string>>[2],
): UrlSort<K> => {
	const next = nextSort<string>(sort, key, options)
	return next.key === null || (next.key === defaults.key && next.dir === defaults.dir)
		? { sortBy: undefined, sortDir: undefined }
		: { sortBy: key, sortDir: next.dir }
}

/** A stable sort by the active column, source order without one. */
export const sortRows = <Row>(
	rows: ReadonlyArray<Row>,
	sort: Sort,
	read: (row: Row, key: string) => SortValue,
): ReadonlyArray<Row> => {
	const key = sort.key
	return key === null
		? rows
		: Arr.sort(
				rows,
				orderOf((a: Row, b: Row) => compareValues(read(a, key), read(b, key), sort.dir)),
			)
}

/** A native numeric comparator as an `Order`: only its sign counts, as with `toSorted`. */
const orderOf =
	<Row>(compare: (a: Row, b: Row) => number): Order.Order<Row> =>
	(a, b) =>
		Order.Number(compare(a, b), 0)

/** `sortRows` on the row field named by the key, `pinned` rows first. */
export const sortRowsByField = <Row, K extends keyof Row>(
	rows: ReadonlyArray<Row>,
	sort: Sort<K>,
	pinned?: (row: Row) => boolean,
): ReadonlyArray<Row> => {
	const key = sort.key
	if (key === null) return rows
	const compare = orderOf((a: Row, b: Row) => compareValues(a[key], b[key], sort.dir))
	if (pinned === undefined) return Arr.sort(rows, compare)
	return [
		...Arr.sort(Arr.filter(rows, pinned), compare),
		...Arr.sort(
			Arr.filter(rows, (row) => !pinned(row)),
			compare,
		),
	]
}

export type SortAccessors<Row> = ReadonlyMap<string, (row: Row) => SortValue>

/** `sortRows` through a table's column accessors; a key without one keeps source order. */
export const sortRowsBy = <Row>(
	rows: ReadonlyArray<Row>,
	sort: SortState,
	accessors: SortAccessors<Row>,
): ReadonlyArray<Row> => {
	const read = sort.key === null ? undefined : accessors.get(sort.key)
	return read === undefined ? rows : sortRows(rows, sort, (row) => read(row))
}
