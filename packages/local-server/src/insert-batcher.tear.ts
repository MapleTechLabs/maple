import { fail, g, generated, host, test } from "@maple/oracle/simulation"
import { Array as Arr, Effect, Exit, Number as Num, Option, Schema, String as Str } from "effect"
import { InsertBatcher, type LocalInsertError, MAX_ROW_CHECKS } from "./insert-batcher"

// OTLP exports overlap while the engine refuses single rows, or every shared insert, or everything for a
// while, or stores the rows and then fails, as it can when a view fails. Each export gets one answer. A
// success means each of its rows was committed exactly once; a failure names how many were committed, and
// those really are in the store. A row gets a second copy only when a failed insert left the first one
// behind. No export waits forever, and none loses rows to another export's bad row or shared insert.
const ROW = /row-(\d+)-(\d+)-(logs|traces)-(ok|bad)/g
/** Two big rows exceed one statement's payload budget, so shared inserts split. */
const MAX_PAYLOAD_BYTES = 200_000
const BIG = Str.repeat(120_000)("x")

const encodeRow = Schema.encodeSync(
	Schema.fromJsonString(Schema.Struct({ body: Schema.String, pad: Schema.String })),
)
const datasourceOf = (name: string) => Str.split("-")(name)[3] ?? ""
const isBad = Str.endsWith("-bad")

type Engine =
	| "up"
	| "refuses"
	/** Refuses inserts of more than one export, as when together they touch too many partitions. */
	| "refuses-shared"
	/** The insert fails with the error of a bad row, as a view that parses a value does. */
	| "stores-then-fails"
	/** The same, and then the engine has no memory to read the rows of every second export. */
	| "stores-then-starves"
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
	/** Rows a failed statement left behind. */
	const leftBehind = new Map<string, number>()
	let wrong: string | null = null
	let waiting = 0
	let exports = 0
	let owesAll = false
	let closed = false
	let checks = 0
	/** Rows of the last failed insert that no check has read yet. */
	let unread = new Set<string>()
	/** Rows still unread when the batcher had used all its checks. */
	const overBudget = new Set<string>()
	const refuse = (message: string, rows: ReadonlyArray<string>, reading: boolean) => {
		if (!reading) unread = new Set(rows)
		throw new Error(message)
	}
	const batcher: InsertBatcher = new InsertBatcher(
		{
			exec(sql: string) {
				// Every statement flushes the batcher first, the batcher's own included
				// (`Chdb.beforeEachStatement`).
				batcher.flush()
				const matches = Arr.fromIterable(Str.matchAll(ROW)(sql))
				const names = Arr.map(matches, ([name]) => name)
				const reading = !Str.startsWith("INSERT")(sql)
				const bad = Arr.some(names, isBad)
				const starved =
					engine === "stores-then-starves" &&
					Arr.some(matches, (row) => Num.remainder(Number(row[1]), 2) === 0)
				checks = reading ? Num.increment(checks) : 0
				if (reading && !bad && !starved) for (const name of names) unread.delete(name)
				if (checks === MAX_ROW_CHECKS) for (const name of unread) overBudget.add(name)
				if (bad) refuse("Code: 27. DB::Exception: cannot parse input", names, reading)
				if (reading && starved) refuse("Code: 173. DB::Exception: cannot allocate", names, reading)
				if (reading) return
				const shared = new Set(Arr.map(matches, (row) => row[1])).size > 1
				if (engine === "refuses" || (engine === "refuses-shared" && shared))
					refuse("Code: 252. DB::Exception: too many parts", names, reading)
				const works = engine === "up" || engine === "refuses-shared"
				const store = works ? committed : leftBehind
				for (const name of names) store.set(name, Num.increment(store.get(name) ?? 0))
				if (!works) refuse("Code: 27. DB::Exception: while pushing to view", names, reading)
			},
		},
		MAX_PAYLOAD_BYTES,
	)
	const judge = (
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
		// More bad exports than the checks can find: the rest go in alone until two fail in a row.
		const unchecked = Arr.some(names, (name) => overBudget.has(name))
		if (
			!answer.ok &&
			good &&
			(engine === "up" || engine === "refuses-shared") &&
			!refusedAsClosed &&
			!unchecked
		)
			wrong ??= "an export of good rows failed while the engine was up"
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
					judge(names, refusedAsClosed, exit),
				)
			}
			return null
		},
		observe: (): Snapshot => ({
			waiting,
			twice: Arr.filter(
				[...committed.keys(), ...leftBehind.keys()],
				(name) =>
					(committed.get(name) ?? 0) > 1 ||
					Num.sum(committed.get(name) ?? 0, leftBehind.get(name) ?? 0) > 2,
			).length,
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
			engine: g.element([
				"up",
				"up",
				"refuses",
				"refuses-shared",
				"stores-then-fails",
				"stores-then-starves",
			] as const),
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
		if (twice > 0) fail(`${id}.twice`, `${twice} rows were stored too often`)
		if (wrong !== null) fail(`${id}.wrong-answer`, wrong)
		if (owesAll && waiting > 0) fail(`${id}.unanswered`, `${waiting} exports still wait after a flush`)
	},
})
