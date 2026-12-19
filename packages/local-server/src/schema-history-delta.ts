import { Array as Arr, Number as Num, String as Str } from "effect"

export interface LineDeltaHunk {
	/** 0-based start line index in the previous version. */
	readonly start: number
	/** Number of lines removed starting at `start`. */
	readonly deleteCount: number
	/** Lines inserted at `start` after removing `deleteCount` lines. */
	readonly insert: ReadonlyArray<string>
}

export interface SchemaDeltaBlock {
	readonly version: number
	readonly hunks: ReadonlyArray<LineDeltaHunk>
}

const VERSION_HEADER = /^-- === v(\d+) ===$/
const HUNK_HEADER = /^-- @@ (\d+),(\d+)$/

const normalizeLf = (text: string): string => Str.replace(/\r\n/g, "\n")(text)

/**
 * Parses an append-only schema delta log (`local-schema-deltas.sql`) into ordered
 * version blocks starting at v2.
 */
export const parseSchemaDeltas = (text: string): ReadonlyArray<SchemaDeltaBlock> => {
	if (text === "") return []
	const rawLines = Str.split("\n")(normalizeLf(text))
	// Ignore a single trailing newline at EOF so splitting matches the lines written.
	const lines = rawLines.at(-1) === "" ? rawLines.slice(0, -1) : rawLines
	const blocks: Array<SchemaDeltaBlock> = []
	let currentVersion: number | undefined = undefined
	let currentHunks: Array<LineDeltaHunk> = []
	let currentHunk: { start: number; deleteCount: number; insert: Array<string> } | undefined =
		undefined

	const flushHunk = () => {
		if (currentHunk !== undefined) {
			currentHunks.push(currentHunk)
			currentHunk = undefined
		}
	}

	const flushBlock = () => {
		flushHunk()
		if (currentVersion !== undefined) {
			blocks.push({ version: currentVersion, hunks: currentHunks })
			currentVersion = undefined
			currentHunks = []
		}
	}

	for (const line of lines) {
		const versionMatch = VERSION_HEADER.exec(line)
		if (versionMatch?.[1] !== undefined) {
			flushBlock()
			currentVersion = Number(versionMatch[1])
			continue
		}
		const hunkMatch = HUNK_HEADER.exec(line)
		if (hunkMatch?.[1] !== undefined && hunkMatch[2] !== undefined) {
			if (currentVersion === undefined)
				throw new Error(`schema delta hunk appeared before any version header: ${line}`)
			flushHunk()
			currentHunk = {
				start: Number(hunkMatch[1]),
				deleteCount: Number(hunkMatch[2]),
				insert: [],
			}
			continue
		}
		if (Str.startsWith("+")(line)) {
			if (currentHunk === undefined)
				throw new Error(`schema delta insertion appeared outside a hunk: ${line}`)
			currentHunk.insert.push(Str.slice(1)(line))
			continue
		}
		if (line === "") continue
		throw new Error(`unexpected line in schema delta log: ${line}`)
	}
	flushBlock()
	return blocks
}

/** Applies ordered, non-overlapping line hunks to `prevLines`, returning the next version's lines. */
export const applyLineDelta = (
	prevLines: ReadonlyArray<string>,
	hunks: ReadonlyArray<LineDeltaHunk>,
): ReadonlyArray<string> => {
	const out: Array<string> = []
	let cursor = 0
	for (const hunk of hunks) {
		if (hunk.start < cursor || Num.sum(hunk.start, hunk.deleteCount) > prevLines.length)
			throw new Error(
				`invalid schema delta hunk @@ ${hunk.start},${hunk.deleteCount} (cursor=${cursor}, length=${prevLines.length})`,
			)
		for (let i = cursor; i < hunk.start; i = Num.increment(i)) {
			const line = prevLines[i]
			if (line !== undefined) out.push(line)
		}
		for (const added of hunk.insert) out.push(added)
		cursor = Num.sum(hunk.start, hunk.deleteCount)
	}
	for (let i = cursor; i < prevLines.length; i = Num.increment(i)) {
		const line = prevLines[i]
		if (line !== undefined) out.push(line)
	}
	return out
}

/**
 * Reconstructs every version from v1 through the tip of `deltasText` as raw SQL strings.
 * Index `version - 1` holds the exact byte-for-byte SQL for `version`.
 */
export const reconstructSchemaVersions = (
	v1Sql: string,
	deltasText: string,
): ReadonlyArray<string> => {
	const blocks = parseSchemaDeltas(deltasText)
	const normalizedV1 = normalizeLf(v1Sql)
	const versions: Array<string> = [normalizedV1]
	let lines: ReadonlyArray<string> = Str.split("\n")(normalizedV1)
	for (const [index, block] of blocks.entries()) {
		const expectedVersion = Num.sum(index, 2)
		if (block.version !== expectedVersion)
			throw new Error(
				`schema delta log expected v${expectedVersion}, found v${block.version}`,
			)
		lines = applyLineDelta(lines, block.hunks)
		versions.push(Arr.join(lines, "\n"))
	}
	return versions
}

/**
 * Computes minimal line-level hunks turning `prevSql` into `nextSql` using Myers' O(ND) diff
 * on the trimmed middle slice, then formats them as a single append-only delta block.
 */
export const computeLineDelta = (
	prevLines: ReadonlyArray<string>,
	nextLines: ReadonlyArray<string>,
): ReadonlyArray<LineDeltaHunk> => {
	let prefix = 0
	while (
		prefix < prevLines.length &&
		prefix < nextLines.length &&
		prevLines[prefix] === nextLines[prefix]
	) {
		prefix = Num.increment(prefix)
	}
	let prevEnd = prevLines.length
	let nextEnd = nextLines.length
	while (
		prevEnd > prefix &&
		nextEnd > prefix &&
		prevLines[Num.decrement(prevEnd)] === nextLines[Num.decrement(nextEnd)]
	) {
		prevEnd = Num.decrement(prevEnd)
		nextEnd = Num.decrement(nextEnd)
	}

	const a = prevLines.slice(prefix, prevEnd)
	const b = nextLines.slice(prefix, nextEnd)
	const n = a.length
	const m = b.length
	if (n === 0 && m === 0) return []
	if (n === 0) return [{ start: prefix, deleteCount: 0, insert: b }]
	if (m === 0) return [{ start: prefix, deleteCount: n, insert: [] }]

	// Myers' shortest edit script on the changed middle slice.
	const max = Num.sum(n, m)
	const offset = max
	const trace: Array<Int32Array> = []
	const v = new Int32Array(Num.increment(Num.multiply(2, max)))
	let foundD = max
	outer: for (let d = 0; d <= max; d = Num.increment(d)) {
		trace.push(v.slice())
		for (let k = -d; k <= d; k = Num.sum(k, 2)) {
			const down =
				k === -d ||
				(k !== d &&
					(v[Num.sum(Num.decrement(k), offset)] ?? 0) <
						(v[Num.sum(Num.increment(k), offset)] ?? 0))
			let x = down
				? (v[Num.sum(Num.increment(k), offset)] ?? 0)
				: Num.increment(v[Num.sum(Num.decrement(k), offset)] ?? 0)
			let y = Num.subtract(x, k)
			while (x < n && y < m && a[x] === b[y]) {
				x = Num.increment(x)
				y = Num.increment(y)
			}
			v[Num.sum(k, offset)] = x
			if (x >= n && y >= m) {
				foundD = d
				break outer
			}
		}
	}

	// Backtrack edits as ("equal" | "delete" | "insert") in reverse order.
	const edits: Array<"equal" | "delete" | "insert"> = []
	let x = n
	let y = m
	for (let d = foundD; d > 0; d = Num.decrement(d)) {
		const prevV = trace[d]
		if (prevV === undefined) break
		const k = Num.subtract(x, y)
		const down =
			k === -d ||
			(k !== d &&
				(prevV[Num.sum(Num.decrement(k), offset)] ?? 0) <
					(prevV[Num.sum(Num.increment(k), offset)] ?? 0))
		const prevK = down ? Num.increment(k) : Num.decrement(k)
		const prevX = prevV[Num.sum(prevK, offset)] ?? 0
		const prevY = Num.subtract(prevX, prevK)
		while (x > prevX && y > prevY) {
			edits.push("equal")
			x = Num.decrement(x)
			y = Num.decrement(y)
		}
		if (x === prevX) {
			edits.push("insert")
			y = Num.decrement(y)
		} else {
			edits.push("delete")
			x = Num.decrement(x)
		}
	}
	while (x > 0 && y > 0) {
		edits.push("equal")
		x = Num.decrement(x)
		y = Num.decrement(y)
	}
	edits.reverse()

	// Coalesce contiguous deletes/inserts into hunks.
	const hunks: Array<LineDeltaHunk> = []
	let ai = 0
	let bi = 0
	let curStart: number | undefined = undefined
	let curDel = 0
	let curIns: Array<string> = []

	const flush = () => {
		if (curStart !== undefined) {
			hunks.push({ start: Num.sum(prefix, curStart), deleteCount: curDel, insert: curIns })
			curStart = undefined
			curDel = 0
			curIns = []
		}
	}

	for (const op of edits) {
		if (op === "equal") {
			flush()
			ai = Num.increment(ai)
			bi = Num.increment(bi)
		} else if (op === "delete") {
			if (curStart === undefined) curStart = ai
			curDel = Num.increment(curDel)
			ai = Num.increment(ai)
		} else {
			if (curStart === undefined) curStart = ai
			const line = b[bi]
			if (line !== undefined) curIns.push(line)
			bi = Num.increment(bi)
		}
	}
	flush()
	return hunks
}

export const formatSchemaDeltaBlock = (
	version: number,
	prevSql: string,
	nextSql: string,
): string => {
	const hunks = computeLineDelta(Str.split("\n")(prevSql), Str.split("\n")(nextSql))
	const out: Array<string> = [`-- === v${version} ===`]
	for (const hunk of hunks) {
		out.push(`-- @@ ${hunk.start},${hunk.deleteCount}`)
		for (const line of hunk.insert) out.push(`+${line}`)
	}
	return `${Arr.join(out, "\n")}\n`
}
