import { fail, g, generated, host, test } from "@maple/oracle/simulation"
import { Array as Arr, Effect, Exit, Number as Num, Option, Schema, String as Str } from "effect"
import { InsertBatcher, type LocalInsertError } from "./insert-batcher"
import { MAX_ESCAPED_PAYLOAD_BYTES } from "./inserts"

// OTLP exports overlap while the engine refuses single rows, or large statements or everything for a
// while. Each export
// gets one answer. A success means each of its rows was committed exactly once; a failure names how
// many were, and those really are in the store. No export waits forever, and none loses rows to
// another export's bad row. (Two bad exports in a row read as the table failing, and then the rest of
// that insert may fail untried: `#retryAlone` documents it, so it is allowed here.)
const ROW = /row-(\d+)-(\d+)-(logs|traces)-(ok|bad)/g
/** Two of these exceed one statement's payload budget, so shared inserts split. */
const BIG = Str.repeat(120_000)("x")
/** No statement within the budget is this long, columns included. */
const LARGE = Num.sum(MAX_ESCAPED_PAYLOAD_BYTES, 20_000)

const encodeRow = Schema.encodeSync(
	Schema.fromJsonString(Schema.Struct({ body: Schema.String, pad: Schema.String })),
)
const datasourceOf = (name: string) => Str.split("-")(name)[3] ?? ""
const isBad = Str.endsWith("-bad")

/** A shared statement the engine refused, and how its exports fared when each was inserted alone. */
interface Retry {
	readonly datasource: string
	readonly owners: ReadonlySet<string>
	readonly tries: Array<{ readonly owner: string; failed: boolean }>
}
type Engine =
	| "up"
	| "refuses"
	/** Refuses statements over the shared budget, as when their rows touch too many partitions. */
	| "refuses-large"
interface Part {
	readonly datasource: "logs" | "traces"
	readonly rows: ReadonlyArray<{ readonly bad: boolean; readonly big: boolean }>
}
type Action =
	/** Exports that arrive in one turn of the event loop, and so share their inserts. */
	| { readonly op: "export"; readonly exports: ReadonlyArray<ReadonlyArray<Part>> }
	| { readonly op: "engine"; readonly engine: Engine }
	| { readonly op: "statement" }
	| { readonly op: "tick" }
	| { readonly op: "close" }

interface Snapshot {
	readonly waiting: number
	readonly twice: number
	/** The first answer that does not match the store, if any. */
	readonly wrong: string | null
	/** Whether the last action gives every queued export its answer. */
	readonly owesAll: boolean
}

const open = (bug: string | undefined) => {
	let engine: Engine = "up"
	const committed = new Map<string, number>()
	let wrong: string | null = null
	let waiting = 0
	let exports = 0
	let owesAll = false
	let closed = false
	let retries: Retry[] = []
	const noteStatement = (rows: ReadonlyArray<RegExpMatchArray>, failed: boolean) => {
		const owners = new Set(Arr.map(rows, (row) => row[1] ?? ""))
		const datasource = rows[0]?.[3] ?? ""
		if (owners.size > 1) {
			if (failed) retries.push({ datasource, owners, tries: [] })
			return
		}
		const retry = retries.at(-1)
		for (const owner of owners) {
			if (retry === undefined || retry.datasource !== datasource || !retry.owners.has(owner)) return
			const last = retry.tries.at(-1)
			// A large export takes several statements.
			if (last?.owner === owner) last.failed ||= failed
			else retry.tries.push({ owner, failed })
		}
	}
	/** Whether an export was left untried because the two tried before it both failed. */
	const givenUp = (owner: string) =>
		Arr.some(
			retries,
			({ owners, tries }) =>
				owners.has(owner) &&
				!Arr.some(tries, (tried) => tried.owner === owner) &&
				tries.length >= 2 &&
				Arr.every(Arr.takeRight(tries, 2), ({ failed }) => failed),
		)
	const batcher: InsertBatcher = new InsertBatcher({
		exec(sql: string) {
			// Every statement flushes the batcher first, the batcher's own included (`Chdb.beforeEachStatement`).
			batcher.flush()
			const rows = Arr.fromIterable(Str.matchAll(ROW)(sql))
			const bad = Arr.some(rows, (row) => row[4] === "bad")
			const large = engine === "refuses-large" && sql.length > LARGE
			noteStatement(rows, bad || large || engine === "refuses")
			if (engine === "refuses") throw new Error("too many parts")
			if (bad) throw new Error("Code: 27. DB::Exception: cannot parse input")
			if (large)
				throw new Error("Code: 252. DB::Exception: Too many partitions for single INSERT block")
			for (const [name] of rows) committed.set(name, Num.increment(committed.get(name) ?? 0))
		},
	})
	const judge = (
		exportId: number,
		names: ReadonlyArray<string>,
		refusedAsClosed: boolean,
		exit: Exit.Exit<number, LocalInsertError>,
	) => {
		waiting = Num.decrement(waiting)
		const stored = Arr.filter(names, (name) => committed.has(name)).length
		const error = Exit.findErrorOption(exit)
		const answer = Exit.isSuccess(exit)
			? { ok: true, accepted: exit.value }
			: {
					ok: false,
					accepted: Option.match(error, { onNone: () => -1, onSome: ({ accepted }) => accepted }),
				}
		const later = Option.match(error, {
			onNone: () => [],
			onSome: ({ datasource }) =>
				Arr.filter(names, (name) => committed.has(name) && datasourceOf(name) > datasource),
		})
		if (later.length > 0) wrong ??= "rows after the failed datasource were committed"
		// Within the failed datasource, inserting stops at the first failure too.
		const inFailed = Arr.filter(
			names,
			(name) => Option.isSome(error) && datasourceOf(name) === error.value.datasource,
		)
		const afterGap = Arr.dropWhile(inFailed, (name) => committed.has(name))
		if (Arr.some(afterGap, (name) => committed.has(name)))
			wrong ??= "a row was committed after one that failed"
		if (answer.accepted !== stored) wrong ??= `answered ${answer.accepted} rows, ${stored} are stored`
		if (answer.ok && stored !== names.length) wrong ??= `succeeded with ${stored} of ${names.length} rows`
		const good = !Arr.some(names, isBad)
		if (!answer.ok && good && engine !== "refuses" && !refusedAsClosed && !givenUp(String(exportId)))
			wrong ??= "an export of good rows failed while the engine was up"
		if (waiting === 0) retries = []
	}
	return {
		async act(action: Action, advance: (ms: number) => Promise<void> | void) {
			owesAll = action.op !== "export" && action.op !== "engine"
			if (action.op === "engine") engine = action.engine
			if (action.op === "tick") await advance(1)
			if (action.op === "statement") batcher.flush()
			if (action.op === "close") {
				batcher.close()
				closed = true
			}
			for (const parts of action.op === "export" ? action.exports : []) {
				const exportId = exports
				exports = Num.increment(exports)
				let row = 0
				const names: string[] = []
				const batches = Arr.map(parts, (part) => ({
					datasource: part.datasource,
					ndjson: Arr.join(
						Arr.map(part.rows, ({ bad, big }) => {
							const name = `row-${exportId}-${row}-${part.datasource}-${bad ? "bad" : "ok"}`
							row = Num.increment(row)
							names.push(name)
							return encodeRow({ body: name, pad: big ? BIG : "" })
						}),
						"\n",
					),
				}))
				waiting = Num.increment(waiting)
				const refusedAsClosed = closed
				// The planted fault: the exporter's retry sends the same rows again.
				if (bug === "double-export") void Effect.runPromiseExit(batcher.insert(batches))
				void Effect.runPromiseExit(batcher.insert(batches)).then((exit) =>
					judge(exportId, names, refusedAsClosed, exit),
				)
			}
			return null
		},
		observe: (): Snapshot => ({
			waiting,
			twice: Arr.filter(Array.from(committed.values()), (count) => count > 1).length,
			wrong,
			owesAll,
		}),
	}
}

const oneExport = g.array(
	g.object({
		datasource: g.element(["logs", "traces"] as const),
		rows: g.array(
			g.object({
				bad: g.element([false, false, false, true] as const),
				big: g.element([false, false, true] as const),
			}),
			{ minLen: 1, maxLen: 3 },
		),
	}),
	{ maxLen: 3 },
)
const actions = g.frequency<Action>(
	[
		6,
		g.object({
			op: g.constant("export" as const),
			exports: g.array(oneExport, { minLen: 1, maxLen: 5 }),
		}),
	],
	[
		1,
		g.object({
			op: g.constant("engine" as const),
			engine: g.element(["up", "up", "refuses", "refuses-large"] as const),
		}),
	],
	[1, g.object({ op: g.constant("statement" as const) })],
	[2, g.object({ op: g.constant("tick" as const) })],
	[1, g.object({ op: g.constant("close" as const) })],
)

const id = "insert-batcher"

export default test({
	id,
	bug: "double-export",
	maxSteps: 16,
	hosts: {
		app: host<ReturnType<typeof open>, Action, null, Snapshot>({
			clock: "virtual",
			open: ({ bug }) => open(bug),
			act: (app, action, { clock }) => app.act(action, (ms) => clock?.advanceMs(ms)),
			observe: (app) => app.observe(),
		}),
	},
	choices: () => [generated("Next", actions)],
	act: (w, action: Action) => {
		w.hosts.app.send(action)
	},
	check(w) {
		const { waiting, twice, wrong, owesAll } = w.snapshots.app
		if (twice > 0) fail(`${id}.twice`, `${twice} rows were committed twice`)
		if (wrong !== null) fail(`${id}.wrong-answer`, wrong)
		if (owesAll && waiting > 0) fail(`${id}.unanswered`, `${waiting} exports still wait after a flush`)
	},
})
