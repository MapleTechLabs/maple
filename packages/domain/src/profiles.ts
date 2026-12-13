import { abs } from "@maple/math"
import { Number as Num, Array as Arr, Order, Result } from "effect"

// Continuous profiling stacks and the per-function totals read off them, shared by the flame
// graph and the MCP `profile_hotspots` tool.

/** Span ids one profile read may name: the span panel cuts a deeper subtree off at the same count. */
export const PROFILE_SPAN_IDS_MAX = 500

/** Where a pod's and a thread's name are stored: the conventions' keys. */
/** The longest filter text (a version, an instance, an attribute key or value) a profile read takes. */
export const PROFILE_FILTER_TEXT_MAX = 512

export const PROFILE_POD_ATTRIBUTE = "k8s.pod.name"
export const PROFILE_THREAD_ATTRIBUTE = "thread.name"

/** One distinct stack and its summed value; `frames` runs root first, the others are parallel. */
export interface ProfileStack {
	readonly frames: ReadonlyArray<string>
	readonly files: ReadonlyArray<string>
	readonly lines: ReadonlyArray<number>
	readonly value: number
}

export interface ProfileInput {
	readonly stacks: ReadonlyArray<ProfileStack>
	/** Every stack in scope, including those past the cap: the gap is drawn as one node. */
	readonly totalValue: number
}

/** A function's identity: same-named closures in one file are told apart by the line they start on. */
export const frameKey = (name: string, file: string, line: number): string =>
	`${name}\u0000${file}\u0000${line}`

export interface FunctionTotal {
	readonly name: string
	readonly file: string
	readonly line: number
	/** Value sampled in the function itself. */
	readonly self: number
	/** Value of every stack the function is on, each stack counted once. */
	readonly total: number
}

const bySelf = Order.mapInput(Order.flip(Order.Number), (row: FunctionTotal) => row.self)
const byTotal = Order.mapInput(Order.flip(Order.Number), (row: FunctionTotal) => row.total)

/** Every function on the stacks with its own value and the value under it, keyed by `keyOf`. */
const functionTotals = (
	input: ProfileInput,
	keyOf: (name: string, file: string, line: number) => string = frameKey,
): ReadonlyMap<string, FunctionTotal> => {
	const totals = new Map<
		string,
		{ name: string; file: string; line: number; self: number; total: number }
	>()
	Arr.forEach(input.stacks, (stack) => {
		if (stack.value <= 0) return
		const seen = new Set<string>()
		const leaf = Num.decrement(stack.frames.length)
		Arr.forEach(stack.frames, (name, index) => {
			const file = stack.files[index] ?? ""
			const line = stack.lines[index] ?? 0
			const key = keyOf(name, file, line)
			const row = totals.get(key) ?? { name, file, line, self: 0, total: 0 }
			totals.set(key, row)
			if (index === leaf) row.self = Num.sum(row.self, stack.value)
			// Recursion puts a function on a stack more than once; its time is counted once.
			if (!seen.has(key)) {
				seen.add(key)
				row.total = Num.sum(row.total, stack.value)
			}
		})
	})
	return totals
}

/** Functions by their own value, heaviest first: where the time (or the bytes) actually went. */
export const topFunctions = (input: ProfileInput, limit: number): ReadonlyArray<FunctionTotal> =>
	Arr.take(Arr.sort([...functionTotals(input).values()], Order.combine(bySelf, byTotal)), limit)

/** The frame a stack with no caller above the function is counted under. */
export const ROOT_CALLER = "(root)"

export interface FunctionCaller {
	readonly name: string
	readonly file: string
	readonly line: number
	/** Value of the stacks where this frame calls the function directly, each stack counted once. */
	readonly value: number
}

const byValue = Order.mapInput(Order.flip(Order.Number), (row: { readonly value: number }) => row.value)

/**
 * Who calls `functionName`, heaviest first: the frame right above each of its appearances.
 * `total` is the value of every stack it is on, so a caller's share is `value / total`.
 */
export const callersOf = (
	input: ProfileInput,
	functionName: string,
	limit: number,
): { readonly total: number; readonly callers: ReadonlyArray<FunctionCaller> } => {
	const callers = new Map<string, { name: string; file: string; line: number; value: number }>()
	let total = 0
	Arr.forEach(input.stacks, (stack) => {
		if (stack.value <= 0 || !stack.frames.includes(functionName)) return
		total = Num.sum(total, stack.value)
		const seen = new Set<string>()
		Arr.forEach(stack.frames, (name, index) => {
			if (name !== functionName) return
			const above = Num.decrement(index)
			const caller =
				above < 0
					? { name: ROOT_CALLER, file: "", line: 0 }
					: {
							name: stack.frames[above] ?? "",
							file: stack.files[above] ?? "",
							line: stack.lines[above] ?? 0,
						}
			const key = frameKey(caller.name, caller.file, caller.line)
			// Recursion can put one caller above the function twice on a stack; it counts once.
			if (seen.has(key)) return
			seen.add(key)
			const row = callers.get(key) ?? { ...caller, value: 0 }
			callers.set(key, row)
			row.value = Num.sum(row.value, stack.value)
		})
	})
	return { total, callers: Arr.take(Arr.sort([...callers.values()], byValue), limit) }
}

/** The heaviest stacks, or only those `functionName` is on, heaviest first. */
export const heaviestStacks = (
	input: ProfileInput,
	functionName: string | undefined,
	limit: number,
): ReadonlyArray<ProfileStack> =>
	Arr.take(
		Arr.sort(
			Arr.filter(
				input.stacks,
				(stack) =>
					stack.value > 0 && (functionName === undefined || stack.frames.includes(functionName)),
			),
			byValue,
		),
		limit,
	)

/** One function on both sides of a comparison; a side it is absent from reads 0. */
export interface FunctionChange {
	readonly name: string
	readonly file: string
	readonly line: number
	readonly beforeSelf: number
	readonly afterSelf: number
	readonly beforeTotal: number
	readonly afterTotal: number
	/** Change in the function's share of its side's whole profile, as a fraction (0.05 is 5 points). */
	readonly selfShareChange: number
}

/** A release moves code, so the two sides of a comparison match a function by name and file. */
const acrossReleases = (name: string, file: string) => frameKey(name, file, 0)

const share = (value: number, whole: number) => (whole > 0 ? Num.divideUnsafe(value, whole) : 0)

const byChange = Order.mapInput(Order.flip(Order.Number), (row: FunctionChange) => abs(row.selfShareChange))
const byAfterSelf = Order.mapInput(Order.flip(Order.Number), (row: FunctionChange) => row.afterSelf)

/**
 * What moved between two profiles, largest shift first. Shares, not raw values, rank the list:
 * the two sides rarely cover the same amount of profiled time.
 */
export const diffFunctions = (
	before: ProfileInput,
	after: ProfileInput,
	limit: number,
): ReadonlyArray<FunctionChange> => {
	const was = functionTotals(before, acrossReleases)
	const now = functionTotals(after, acrossReleases)
	const keys = Arr.dedupe([...was.keys(), ...now.keys()])
	const changes = Arr.filterMap(keys, (key) => {
		const old = was.get(key)
		const current = now.get(key)
		const frame = current ?? old
		if (frame === undefined) return Result.failVoid
		const beforeSelf = old?.self ?? 0
		const afterSelf = current?.self ?? 0
		const selfShareChange = Num.subtract(
			share(afterSelf, after.totalValue),
			share(beforeSelf, before.totalValue),
		)
		return selfShareChange === 0
			? Result.failVoid
			: Result.succeed({
					name: frame.name,
					file: frame.file,
					line: frame.line,
					beforeSelf,
					afterSelf,
					beforeTotal: old?.total ?? 0,
					afterTotal: current?.total ?? 0,
					selfShareChange,
				})
	})
	return Arr.take(Arr.sort(changes, Order.combine(byChange, byAfterSelf)), limit)
}
