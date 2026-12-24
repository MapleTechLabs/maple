import { fail, g, generated, host, test } from "@maple/oracle/simulation"
import { configurePrivacy, resetConsentForTests, setConsent } from "@maple/browser-session"
import { type OfflineQueue, startOfflineQueue } from "./offline"

// Two tabs of one origin keep batches the exporter gave up on, and send them when they can. The
// server fails, stalls or refuses, tabs reload, and the visitor may withdraw consent. The server
// takes a batch at most once, a withdrawn batch is never sent, and once the server is healthy and
// the browser reconnects, nothing sendable stays behind.
const CLAIM_MS = 60_000

type Server = "ok" | "busy" | "refuses" | "stalls" | "unreachable"
type Action =
	| { readonly op: "stash"; readonly tab: 0 | 1; readonly count: number }
	| { readonly op: "resend"; readonly tab: 0 | 1 }
	| { readonly op: "online" }
	| { readonly op: "server"; readonly server: Server }
	| { readonly op: "reload"; readonly tab: 0 | 1 }
	| { readonly op: "withdraw" }
	| { readonly op: "wait"; readonly ms: number }
	| { readonly op: "recover" }

interface Snapshot {
	readonly takenTwice: number
	readonly sentAfterWithdrawal: number
	readonly stored: number
	/** The last action healed the server, let every claim expire and reconnected. */
	readonly recovered: boolean
	readonly undelivered: number
}

const microtasks = async (turns: number) => {
	for (let turn = 0; turn < turns; turn++) await Promise.resolve()
}

interface FakeTransaction {
	oncomplete?: () => void
	onabort?: () => void
	readonly error: unknown
}
interface FakeRequest<A> {
	onsuccess?: () => void
	onerror?: () => void
	result?: A
}
interface FakeRow {
	readonly id: number
}

/**
 * One origin's IndexedDB with one store. Transactions run one after another, a request's callback
 * may issue the next request, and a transaction with none left commits: later requests throw.
 */
const makeIndexedDb = () => {
	const rows = new Map<number, unknown>()
	let nextId = 1
	let tail: Promise<void> = Promise.resolve()
	const transaction = () => {
		const pending: Array<() => void> = []
		let finished = false
		const tx: FakeTransaction = { error: null }
		const request = <A>(run: () => A) => {
			if (finished) throw new Error("TransactionInactiveError")
			const handle: FakeRequest<A> = {}
			pending.push(() => {
				handle.result = run()
				handle.onsuccess?.()
			})
			return handle
		}
		const earlier = tail
		tail = (async () => {
			await earlier
			await microtasks(12)
			for (let next = pending.shift(); next !== undefined; next = pending.shift()) {
				next()
				await microtasks(12)
			}
			finished = true
			tx.oncomplete?.()
		})()
		const objectStore = () => ({
			transaction: tx,
			add: (row: Omit<FakeRow, "id">) =>
				request(() => {
					rows.set(nextId, structuredClone({ ...row, id: nextId }))
					nextId += 1
				}),
			get: (id: number) => request(() => structuredClone(rows.get(id))),
			getAll: () => request(() => structuredClone([...rows.values()])),
			getAllKeys: () => request(() => [...rows.keys()]),
			put: (row: FakeRow) =>
				request(() => {
					rows.set(row.id, structuredClone(row))
				}),
			delete: (id: number) =>
				request(() => {
					rows.delete(id)
				}),
			clear: () => request(() => rows.clear()),
		})
		return { objectStore }
	}
	const factory = {
		open: () => {
			const database = { transaction, close: () => {}, createObjectStore: () => {} }
			const handle: FakeRequest<typeof database> = { result: database }
			void microtasks(3).then(() => handle.onsuccess?.())
			return handle
		},
	}
	return { factory, count: () => rows.size }
}

const makeLocks = () => {
	let tail: Promise<unknown> = Promise.resolve()
	return {
		request: (_name: string, run: () => Promise<void>) => {
			const held = tail.then(run)
			tail = held.catch(() => {})
			return held
		},
	}
}

const setGlobal = (name: string, value: unknown) =>
	Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })

const open = (bug: string | undefined, locks: boolean) => {
	resetConsentForTests()
	const idb = makeIndexedDb()
	const page = new EventTarget()
	const storage = new Map<string, string>()
	setGlobal("indexedDB", idb.factory)
	setGlobal("window", page)
	setGlobal("navigator", locks ? { onLine: true, locks: makeLocks() } : { onLine: true })
	setGlobal("localStorage", {
		getItem: (key: string) => storage.get(key) ?? null,
		setItem: (key: string, value: string) => storage.set(key, value),
		removeItem: (key: string) => storage.delete(key),
	})
	let server: Server = "ok"
	const taken = new Map<number, number>()
	const refused = new Set<number>()
	const withdrawn = new Set<number>()
	let sentAfterWithdrawal = 0
	setGlobal(
		"fetch",
		async (_url: string, init: { readonly body: Uint8Array; readonly signal: AbortSignal }) => {
			const id = Number(new TextDecoder().decode(init.body))
			if (withdrawn.has(id)) sentAfterWithdrawal += 1
			const mode = server
			if (mode === "stalls")
				await new Promise<never>((_, reject) => {
					init.signal.addEventListener("abort", () => reject(new Error("AbortError")))
				})
			await new Promise((resolve) => setTimeout(resolve, 50))
			if (mode === "unreachable") throw new TypeError("Failed to fetch")
			if (mode === "ok") {
				taken.set(id, (taken.get(id) ?? 0) + 1)
				// The planted fault: the server takes the batch but answers that it is overloaded.
				return new Response(null, { status: bug === "lost-answer" ? 503 : 200 })
			}
			if (mode === "refuses") refused.add(id)
			return new Response(null, { status: mode === "busy" ? 503 : 400 })
		},
	)
	configurePrivacy({ requireConsent: true })
	setConsent(true)
	const start = () =>
		startOfflineQueue({ endpoint: "https://ingest.test", headers: { Authorization: "Bearer k" } })
	const tabs: [OfflineQueue, OfflineQueue] = [start(), start()]
	let stashed = 0
	let recovered = false
	return {
		async act(action: Action, advanceClock: (ms: number) => Promise<void> | void) {
			recovered = false
			// Storage answers in promises, which take no time, so time passes in slices with those between:
			// one long jump would skip the timers they are about to set.
			const advance = async (ms: number) => {
				await microtasks(300)
				for (let left = ms; left > 0;) {
					const slice = Math.min(left, 500)
					await advanceClock(slice)
					await microtasks(300)
					left -= slice
				}
			}
			if (action.op === "stash")
				for (let i = 0; i < action.count; i++) {
					tabs[action.tab].stash("traces", new TextEncoder().encode(String(stashed)))
					stashed += 1
				}
			if (action.op === "resend") void tabs[action.tab].resend()
			if (action.op === "online") page.dispatchEvent(new Event("online"))
			if (action.op === "server") server = action.server
			if (action.op === "reload") {
				tabs[action.tab].stop()
				tabs[action.tab] = start()
			}
			if (action.op === "withdraw") {
				for (let id = 0; id < stashed; id++) withdrawn.add(id)
				setConsent(false)
				await advance(10)
				setConsent(true)
				await advance(10)
			}
			if (action.op === "wait") await advance(action.ms)
			if (action.op === "recover") {
				server = "ok"
				await advance(CLAIM_MS + 1)
				page.dispatchEvent(new Event("online"))
				await advance(CLAIM_MS)
				recovered = true
			}
			return null
		},
		observe: (): Snapshot => {
			let undelivered = 0
			for (let id = 0; id < stashed; id++)
				if (!taken.has(id) && !refused.has(id) && !withdrawn.has(id)) undelivered += 1
			return {
				takenTwice: [...taken.values()].filter((times) => times > 1).length,
				sentAfterWithdrawal,
				stored: idb.count(),
				recovered,
				undelivered,
			}
		},
	}
}

const tab = g.element([0, 1] as const)
const op = <const Name extends Action["op"]>(name: Name) => g.constant(name)
const actions = g.frequency<Action>(
	[5, g.object({ op: op("stash"), tab, count: g.element([1, 2, 5] as const) })],
	[2, g.object({ op: op("resend"), tab })],
	[2, g.object({ op: op("online") })],
	[
		4,
		g.object({
			op: op("server"),
			server: g.element(["ok", "busy", "refuses", "stalls", "unreachable"] as const),
		}),
	],
	[1, g.object({ op: op("reload"), tab })],
	[1, g.object({ op: op("withdraw") })],
	[3, g.object({ op: op("wait"), ms: g.element([1, 49, 50, 30_000, CLAIM_MS] as const) })],
	[2, g.object({ op: op("recover") })],
)

const id = "offline-queue"

export default test({
	id,
	bug: "lost-answer",
	maxSteps: 14,
	hosts: {
		app: host<ReturnType<typeof open>, Action, null, Snapshot>({
			clock: "virtual",
			open: ({ bug, seed }) => open(bug, seed % 2n === 0n),
			act: (app, action, { clock }) => app.act(action, (ms) => clock?.advanceMs(ms)),
			observe: (app) => app.observe(),
		}),
	},
	choices: () => [generated("Next", actions)],
	act: (w, action: Action) => {
		w.hosts.app.send(action)
	},
	check(w) {
		const { takenTwice, sentAfterWithdrawal, stored, recovered, undelivered } = w.snapshots.app
		if (takenTwice > 0) fail(`${id}.sent-twice`, `the server took ${takenTwice} batches twice`)
		if (sentAfterWithdrawal > 0)
			fail(`${id}.withdrawn`, `${sentAfterWithdrawal} batches went out after consent was withdrawn`)
		if (recovered && stored > 0) fail(`${id}.left-behind`, `${stored} batches stayed after a recovery`)
		if (recovered && undelivered > 0)
			fail(`${id}.lost`, `${undelivered} batches never reached the server`)
	},
})
