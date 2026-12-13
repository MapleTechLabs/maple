import { Number as Num, Array as Arr, Order, Record as Rec, type Schema } from "effect"

/** A finite transition system. Each successor is one atomic action. */
export interface Model<S extends Schema.Json> {
	readonly initial: S
	readonly next: (state: S) => Iterable<readonly [action: string, state: S]>
	/** Set when the model includes terminal states (for example a bounded clock). */
	readonly allowDeadlock?: boolean
	/** Exceeding this bound aborts the check. It can never produce a pass. */
	readonly maxStates?: number
}

interface Node<S> {
	readonly state: S
	readonly action: string
	readonly parent?: Node<S>
}

const trace = <S>(node: Node<S>) => {
	const path: Array<{ action: string; state: S }> = []
	for (let n: Node<S> | undefined = node; n !== undefined; n = n.parent)
		path.push({ action: n.action, state: n.state })
	return Arr.reverse(path)
}

const isList = (value: Schema.Json): value is Schema.JsonArray => Arr.isArray(value)

const field = (value: Schema.JsonObject | Schema.JsonArray, name: string) => {
	const descriptor = Object.getOwnPropertyDescriptor(value, name)
	if (!descriptor?.enumerable || !("value" in descriptor))
		throw new TypeError("Expected a plain data property")
}

// Intern child IDs within one search. Shared subtrees take one traversal, and
// separate copies of the same data get the same ID. No hash collisions can
// discard a reachable state because the map compares complete structural keys.
const makeStateId = () => {
	const ids = new Map<string, number>()
	const cached = new WeakMap<object, number | null>()
	const intern = (key: string) => {
		const existing = ids.get(key)
		if (existing !== undefined) return existing
		const id = ids.size
		ids.set(key, id)
		return id
	}

	const stateId = (value: Schema.Json): number => {
		if (value === null || typeof value === "boolean") return intern(String(value))
		if (typeof value === "string") return intern(`s${value}`)
		if (typeof value === "number" && Number.isFinite(value))
			return intern(Object.is(value, -0) ? "-0" : String(value))
		if (typeof value !== "object") throw new TypeError("Expected finite JSON state")
		const previous = cached.get(value)
		if (previous === null) throw new TypeError("Cyclic state data")
		if (previous !== undefined) return previous
		cached.set(value, null)
		Object.freeze(value)
		const id = isList(value) ? arrayId(value) : recordId(value)
		cached.set(value, id)
		return id
	}

	const arrayId = (value: Schema.JsonArray) => {
		if (Reflect.ownKeys(value).length !== Num.increment(value.length))
			throw new TypeError("Expected a dense array")
		const children: number[] = []
		for (let i = 0; i < value.length; i = Num.increment(i)) {
			field(value, String(i))
			children.push(stateId(Arr.getUnsafe(value, i)))
		}
		return intern(`[${Arr.join(Arr.map(children, String), ",")}]`)
	}

	const recordId = (value: Schema.JsonObject) => {
		if (Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError("Expected a plain record")
		for (const name of Reflect.ownKeys(value)) {
			if (typeof name !== "string") throw new TypeError("Expected string keys")
			field(value, name)
		}
		const entries = Arr.sortWith(Rec.toEntries(value), ([name]) => name, Order.String)
		const members = Arr.map(entries, ([k, v]) => `${stateId(k)}:${stateId(v)}`)
		return intern(`{${Arr.join(members, ",")}}`)
	}

	return stateId
}

/** Breadth-first search. A pass exhausts the reachable graph. A failed invariant
 * returns a shortest path including the initial state and the violating state. */
export const explore = <S extends Schema.Json>(
	model: Model<S>,
	invariants: Readonly<Record<string, (state: S) => boolean>>,
) => {
	const checks = Rec.toEntries(invariants)
	if (checks.length === 0) throw new Error("Expected at least one invariant")
	const limit = model.maxStates ?? 100_000
	if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Invalid state limit")
	const stateId = makeStateId()
	const initial = model.initial
	const queue: Array<Node<S>> = [{ action: "Init", state: initial }]
	const seen = new Set([stateId(initial)])
	let transitions = 0

	// Array iteration visits nodes appended during expansion, in discovery order.
	for (const node of queue) {
		for (const [invariant, holds] of checks) {
			if (!holds(node.state)) return { _tag: "Violated", invariant, trace: trace(node) } as const
		}
		const before = transitions
		for (const [action, state] of model.next(node.state)) {
			transitions = Num.increment(transitions)
			const id = stateId(state)
			if (seen.has(id)) continue
			if (seen.size >= limit) throw new RangeError(`Exploration exceeded ${limit} states at ${action}`)
			seen.add(id)
			queue.push({ action, state, parent: node })
		}
		if (transitions === before && !model.allowDeadlock)
			return { _tag: "Deadlock", trace: trace(node) } as const
	}
	return { _tag: "Passed", states: seen.size, transitions } as const
}
