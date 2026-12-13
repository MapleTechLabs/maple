import { Array as Arr, Order, Record as Rec, type Schema } from "effect"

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

// Length-prefixed strings cannot impersonate delimiters. Sort record keys so
// insertion order is irrelevant, and freeze snapshots to protect earlier paths.
const key = (value: Schema.Json): string => {
	if (value === null || typeof value === "boolean") return String(value)
	if (typeof value === "string") return `s${value.length}:${value}`
	if (typeof value === "number" && Number.isFinite(value))
		return Object.is(value, -0) ? "-0" : String(value)
	if (typeof value !== "object") throw new TypeError("Expected finite JSON state")
	Object.freeze(value)
	if (isList(value)) {
		if (Reflect.ownKeys(value).length !== value.length + 1) throw new TypeError("Expected a dense array")
		for (let i = 0; i < value.length; i++) field(value, String(i))
		return `[${Arr.join(Arr.map(value, key), ",")}]`
	}
	if (Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError("Expected a plain record")
	for (const name of Reflect.ownKeys(value)) {
		if (typeof name !== "string") throw new TypeError("Expected string keys")
		field(value, name)
	}
	const entries = Arr.sortWith(Rec.toEntries(value), ([name]) => name, Order.String)
	return `{${Arr.join(
		Arr.map(entries, ([k, v]) => `${key(k)}:${key(v)}`),
		",",
	)}}`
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
	const queue: Array<Node<S>> = [{ action: "Init", state: model.initial }]
	const seen = new Set([key(model.initial)])
	let transitions = 0

	// Array iteration visits nodes appended during expansion, in discovery order.
	for (const node of queue) {
		for (const [invariant, holds] of checks) {
			if (!holds(node.state)) return { _tag: "Violated", invariant, trace: trace(node) } as const
		}
		const before = transitions
		for (const [action, state] of model.next(node.state)) {
			transitions++
			const id = key(state)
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
