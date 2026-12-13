import { Array as Arr, Number as Num, Order, Record as Rec, type Schema } from "effect"

/** A finite transition system. Each successor is one atomic action. */
export interface Model<S extends Schema.Json> {
	readonly initial: S
	readonly next: (state: S) => Iterable<readonly [action: string, state: S]>
	/** States where the system may stop (for example a bounded clock at its end). Any other
	 * state without successors is a Deadlock, so a dropped transition still fails. */
	readonly terminal?: (state: S) => boolean
	/** Allows every dead end. Prefer `terminal`: this also hides a dropped transition. */
	readonly allowDeadlock?: boolean
	/** Maps a state to its representative under a symmetry, such as interchangeable workers
	 * sorted. States with equal representatives are explored once, from the first one found. */
	readonly symmetry?: (state: S) => S
	/** Exceeding this bound aborts the check. It can never produce a pass. */
	readonly maxStates?: number
}

export interface Options<S> {
	/** Checked on every transition, including ones into states already seen. */
	readonly actionInvariants?: Readonly<Record<string, (from: S, action: string, to: S) => boolean>>
	/** Goals every behavior reaches: each fair infinite path and each path to a dead end. */
	readonly eventually?: Readonly<Record<string, (state: S) => boolean>>
	/** Action names under weak fairness for `eventually`. Default: every action. */
	readonly fair?: (action: string) => boolean
}

export interface Step<S> {
	readonly action: string
	readonly state: S
}

export type Result<S> =
	| { readonly _tag: "Passed"; readonly states: number; readonly transitions: number }
	| { readonly _tag: "Violated"; readonly invariant: string; readonly trace: Array<Step<S>> }
	| { readonly _tag: "ActionViolated"; readonly invariant: string; readonly trace: Array<Step<S>> }
	| { readonly _tag: "Deadlock"; readonly trace: Array<Step<S>> }
	/** `trace` runs from Init to where the goal is lost for good; `cycle` (empty at a dead end)
	 * returns to the trace's last state and repeats forever. */
	| {
			readonly _tag: "Liveness"
			readonly goal: string
			readonly trace: Array<Step<S>>
			readonly cycle: Array<Step<S>>
	  }

interface Node<S> {
	readonly state: S
	readonly action: string
	readonly parent: number
	readonly edges: Array<readonly [action: string, to: number]>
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

const at = <A>(xs: ReadonlyArray<A>, index: number): A => Arr.getUnsafe(xs, index)

const path = <S>(nodes: ReadonlyArray<Node<S>>, parents: ReadonlyArray<number>, end: number) => {
	const steps: Array<Step<S>> = []
	for (let i = end; i !== -1; i = at(parents, i))
		steps.push({ action: at(nodes, i).action, state: at(nodes, i).state })
	return Arr.reverse(steps)
}

/** Breadth-first search. A pass exhausts the reachable graph. A failed invariant
 * returns a shortest path including the initial state and the violating state. */
export const explore = <S extends Schema.Json>(
	model: Model<S>,
	invariants: Readonly<Record<string, (state: S) => boolean>>,
	options: Options<S> = {},
): Result<S> => {
	const checks = Rec.toEntries(invariants)
	const actionChecks = Rec.toEntries(options.actionInvariants ?? {})
	const goals = Rec.toEntries(options.eventually ?? {})
	if (Arr.isReadonlyArrayEmpty([...checks, ...actionChecks, ...goals]))
		throw new Error("Expected at least one invariant")
	// A reduced graph's cycles may not close on a concrete state, so a lasso could not be replayed.
	if (model.symmetry !== undefined && Arr.isReadonlyArrayNonEmpty(goals))
		throw new Error(
			"`eventually` cannot be combined with `symmetry`: check liveness on the unreduced model",
		)
	const limit = model.maxStates ?? 100_000
	if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Invalid state limit")
	const stateId = makeStateId()
	const symmetry = model.symmetry
	// Interning the state itself freezes and validates it, even when a representative is used.
	const key = (state: S) => {
		const id = stateId(state)
		return symmetry === undefined ? id : stateId(symmetry(state))
	}
	const initial = model.initial
	const nodes: Array<Node<S>> = [{ action: "Init", state: initial, parent: -1, edges: [] }]
	const index = new Map([[key(initial), 0]])
	const parents = () => Arr.map(nodes, (node) => node.parent)
	// Only liveness reads edges; a safety-only search counts transitions without keeping them.
	const keepEdges = Arr.isReadonlyArrayNonEmpty(goals)
	let transitions = 0

	// Array iteration visits nodes appended during expansion, in discovery order.
	for (const [i, node] of nodes.entries()) {
		for (const [invariant, holds] of checks) {
			if (!holds(node.state)) return { _tag: "Violated", invariant, trace: path(nodes, parents(), i) }
		}
		let successors = 0
		for (const [action, state] of model.next(node.state)) {
			successors = Num.increment(successors)
			transitions = Num.increment(transitions)
			const id = key(state)
			for (const [invariant, holds] of actionChecks) {
				if (!holds(node.state, action, state))
					return {
						_tag: "ActionViolated",
						invariant,
						trace: [...path(nodes, parents(), i), { action, state }],
					}
			}
			let to = index.get(id)
			if (to === undefined) {
				if (nodes.length >= limit)
					throw new RangeError(`Exploration exceeded ${limit} states at ${action}`)
				to = nodes.length
				index.set(id, to)
				nodes.push({ action, state, parent: i, edges: [] })
			}
			if (keepEdges) node.edges.push([action, to])
		}
		if (successors === 0 && !model.allowDeadlock && model.terminal?.(node.state) !== true)
			return { _tag: "Deadlock", trace: path(nodes, parents(), i) }
	}
	for (const [goal, reached] of goals) {
		const failure = liveness(nodes, goal, reached, options.fair ?? (() => true))
		if (failure !== undefined) return failure
	}
	return { _tag: "Passed", states: nodes.length, transitions }
}

type Edge = readonly [action: string, to: number]

/** Strongly connected components of the states `inside` selects (iterative Tarjan). -1 outside. */
const components = (
	count: number,
	inside: (i: number) => boolean,
	succ: (i: number) => ReadonlyArray<number>,
) => {
	const order = Arr.makeBy(count, () => -1)
	const low = Arr.makeBy(count, () => 0)
	const onStack = Arr.makeBy(count, () => false)
	const component = Arr.makeBy(count, () => -1)
	const stack: number[] = []
	let counter = 0
	let components = 0
	const open = (v: number) => {
		order[v] = counter
		low[v] = counter
		counter = Num.increment(counter)
		stack.push(v)
		onStack[v] = true
	}
	for (const root of Arr.makeBy(count, (i) => i)) {
		if (!inside(root) || at(order, root) !== -1) continue
		open(root)
		const work: Array<[node: number, next: number]> = [[root, 0]]
		while (work.length > 0) {
			const top = at(work, Num.decrement(work.length))
			const [v, k] = top
			const out = succ(v)
			if (k < out.length) {
				top[1] = Num.increment(k)
				const w = at(out, k)
				if (at(order, w) === -1) {
					open(w)
					work.push([w, 0])
				} else if (at(onStack, w)) low[v] = Num.min(at(low, v), at(order, w))
				continue
			}
			work.pop()
			if (work.length > 0) {
				const [u] = at(work, Num.decrement(work.length))
				low[u] = Num.min(at(low, u), at(low, v))
			}
			if (at(low, v) !== at(order, v)) continue
			for (let w = stack.pop(); w !== undefined; w = w === v ? undefined : stack.pop()) {
				onStack[w] = false
				component[w] = components
			}
			components = Num.increment(components)
		}
	}
	return component
}

/**
 * A behavior that never reaches `goal`: a path through states where it fails, ending at a dead end
 * or in a fair cycle. Weak fairness per fair action name: an action enabled in every state of the
 * cycle must be taken in it. A component holds a fair cycle exactly when each fair action enabled
 * in all its states labels one of its internal edges.
 */
const liveness = <S>(
	nodes: ReadonlyArray<Node<S>>,
	goal: string,
	reached: (state: S) => boolean,
	fair: (action: string) => boolean,
): Result<S> | undefined => {
	const bad = Arr.map(nodes, (node) => !reached(node.state))
	if (!at(bad, 0)) return undefined
	// Precomputed once: the edges among failing states, their targets and each state's enabled names.
	const failing = Arr.map(nodes, (node) => Arr.filter(node.edges, ([, to]) => at(bad, to)))
	const targets = Arr.map(failing, (edges) => Arr.map(edges, ([, to]) => to))
	const succ = (i: number): ReadonlyArray<Edge> => at(failing, i)
	const component = components(
		nodes.length,
		(i) => at(bad, i),
		(i) => at(targets, i),
	)
	const members = Arr.groupBy(
		Arr.filter(
			Arr.makeBy(nodes.length, (i) => i),
			(i) => at(component, i) !== -1,
		),
		(i) => String(at(component, i)),
	)
	const enabledNames = Arr.map(nodes, (node) => new Set(Arr.map(node.edges, ([action]) => action)))
	const enabled = (i: number) => at(enabledNames, i)
	const internal = (c: number) => (edge: Edge) => at(component, edge[1]) === c
	const names = (c: number) =>
		Arr.dedupe(
			Arr.flatMap(members[String(c)] ?? [], (i) =>
				Arr.filter(
					Arr.map(at(nodes, i).edges, ([a]) => a),
					fair,
				),
			),
		)
	const everywhere = (c: number, action: string) =>
		Arr.every(members[String(c)] ?? [], (i) => enabled(i).has(action))
	const verdicts = new Map<number, boolean>()
	const hasFairCycle = (c: number) => {
		const known = verdicts.get(c)
		if (known !== undefined) return known
		const inner = Arr.flatMap(members[String(c)] ?? [], (i) => Arr.filter(succ(i), internal(c)))
		const taken = new Set(Arr.map(inner, ([action]) => action))
		const verdict = inner.length > 0 && Arr.every(names(c), (a) => taken.has(a) || !everywhere(c, a))
		verdicts.set(c, verdict)
		return verdict
	}

	// Breadth first through failing states, so the trace to the dead end or cycle is shortest.
	const via = new Map<number, readonly [parent: number, action: string]>([[0, [-1, "Init"]]])
	const queue = [0]
	const trace = (end: number) => {
		const steps: Array<Step<S>> = []
		for (let i = end; i !== -1;) {
			const [parent, action] = via.get(i) ?? [-1, "Init"]
			steps.push({ action, state: at(nodes, i).state })
			i = parent
		}
		return Arr.reverse(steps)
	}
	for (const u of queue) {
		if (at(nodes, u).edges.length === 0) return { _tag: "Liveness", goal, trace: trace(u), cycle: [] }
		const c = at(component, u)
		if (hasFairCycle(c))
			return {
				_tag: "Liveness",
				goal,
				trace: trace(u),
				cycle: fairCycle(
					nodes,
					u,
					c,
					component,
					names(c),
					(a) => everywhere(c, a),
					(i, a) => enabled(i).has(a),
				),
			}
		for (const [action, to] of succ(u)) {
			if (via.has(to)) continue
			via.set(to, [u, action])
			queue.push(to)
		}
	}
	return undefined
}

/** A cycle from `entry` within its component that meets every weak-fairness obligation. */
const fairCycle = <S>(
	nodes: ReadonlyArray<Node<S>>,
	entry: number,
	c: number,
	component: ReadonlyArray<number>,
	names: ReadonlyArray<string>,
	everywhere: (action: string) => boolean,
	enabled: (i: number, action: string) => boolean,
) => {
	const inner = (i: number) => Arr.filter(at(nodes, i).edges, ([, to]) => at(component, to) === c)
	const steps: Array<Step<S>> = []
	const visited = new Set([entry])
	const taken = new Set<string>()
	let current = entry
	// Scans the visited states in place and stops at the first that disables `action`, so many
	// local obligations cost one lookup each instead of a copy of the whole visited set.
	const disabledOnCycle = (action: string) => {
		for (const i of visited) if (!enabled(i, action)) return true
		return false
	}
	const go = (edges: ReadonlyArray<Edge>) => {
		for (const [action, to] of edges) {
			steps.push({ action, state: at(nodes, to).state })
			visited.add(to)
			taken.add(action)
			current = to
		}
	}
	// Shortest route inside the component to the first state `done` accepts.
	const route = (done: (i: number) => boolean): ReadonlyArray<Edge> => {
		const back = new Map<number, readonly [number, Edge] | undefined>([[current, undefined]])
		const queue = [current]
		for (const u of queue) {
			if (done(u)) {
				const edges: Edge[] = []
				for (let step = back.get(u); step !== undefined; step = back.get(step[0])) edges.push(step[1])
				return Arr.reverse(edges)
			}
			for (const edge of inner(u)) {
				if (back.has(edge[1])) continue
				back.set(edge[1], [u, edge])
				queue.push(edge[1])
			}
		}
		throw new Error("Expected a strongly connected component")
	}
	const takeFrom = (action: string) => (i: number) => Arr.some(inner(i), ([a]) => a === action)
	for (const action of names) {
		if (everywhere(action)) {
			if (taken.has(action)) continue
			go(route(takeFrom(action)))
			go(Arr.filter(inner(current), ([a]) => a === action).slice(0, 1))
		} else if (!disabledOnCycle(action)) {
			go(route((i) => !enabled(i, action)))
		}
	}
	if (steps.length === 0) go(inner(current).slice(0, 1))
	go(route((i) => i === entry))
	return steps
}
