import { describe, expect, it } from "@effect/vitest"
import { Arbitrary, Array as Arr, Effect } from "effect"
import { Commands, Gen } from "./index"

// A command that refers to itself, so plain formatting would never end.
interface Loop {
	readonly _tag: "Loop"
	self?: Loop
}

type Cmd = { readonly _tag: "Push"; readonly value: number } | { readonly _tag: "Pop" }

const command: Arbitrary.Arbitrary<Cmd> = Gen.oneOf(
	Gen.map(Gen.int(0, 9), (value): Cmd => ({ _tag: "Push", value })),
	Gen.Constant<Cmd>({ _tag: "Pop" }),
)

// A stack whose real side may drop pushes past `capacity`; the model never does.
const stack = (capacity: number, counts = { opened: 0, closed: 0 }) => ({
	id: "stack",
	command,
	maxCommands: 12,
	model: {
		initial: (): ReadonlyArray<number> => [],
		precondition: (model: ReadonlyArray<number>, cmd: Cmd) => cmd._tag === "Push" || model.length > 0,
		next: (model: ReadonlyArray<number>, cmd: Cmd) =>
			cmd._tag === "Push" ? [...model, cmd.value] : Arr.dropRight(model, 1),
	},
	real: {
		setup: Effect.acquireRelease(
			Effect.sync(() => {
				counts.opened++
				return { items: Arr.empty<number>() }
			}),
			() =>
				Effect.sync(() => {
					counts.closed++
				}),
		),
		run: (real: { items: number[] }, cmd: Cmd) =>
			Effect.sync(() => {
				if (cmd._tag === "Push") {
					if (real.items.length < capacity) real.items.push(cmd.value)
					return undefined
				}
				// Popping an empty stack is a bug in the test, which the precondition prevents.
				if (real.items.length === 0) throw new Error("pop on empty stack")
				return real.items.pop()
			}),
		observe: (real: { items: number[] }) => Effect.sync(() => [...real.items]),
	},
	check: (model: ReadonlyArray<number>, _reply: number | undefined, snapshot: ReadonlyArray<number>) =>
		snapshot.length === model.length && Arr.every(snapshot, (x, i) => x === model[i]),
})

describe("Commands", () => {
	it("passes a real system that matches its model, closing every setup", async () => {
		const counts = { opened: 0, closed: 0 }
		const result = await Effect.runPromise(Commands.check(stack(100, counts), { runs: 50, seed: 1 }))
		expect(result._tag).toBe("Passed")
		expect(counts.opened).toBeGreaterThan(0)
		expect(counts.closed).toBe(counts.opened)
	})

	it("never runs a command whose precondition fails, also while shrinking", async () => {
		// Capacity 3 fails once four items are held. Every Pop on the way is precondition-guarded.
		const result = await Effect.runPromise(Commands.check(stack(3), { runs: 200, seed: 7 }))
		expect(result._tag).toBe("Falsified")
		if (result._tag !== "Falsified") return
		expect(result.failure).not.toMatchObject({
			error: { message: expect.stringContaining("empty stack") },
		})
	})

	it("shrinks a failing sequence to the shortest one that still fails", async () => {
		const result = await Effect.runPromise(Commands.check(stack(3), { runs: 200, seed: 3 }))
		expect(result._tag).toBe("Falsified")
		if (result._tag !== "Falsified") return
		const pushes = Arr.filter(result.shrunkInput, (cmd) => cmd._tag === "Push")
		expect(result.shrunkInput).toHaveLength(4)
		expect(pushes).toHaveLength(4)
	})

	it("keeps a failure typed when a command cannot be formatted plainly", async () => {
		const loop: Loop = { _tag: "Loop" }
		loop.self = loop
		const result = await Effect.runPromise(
			Commands.check(
				{
					id: "loop",
					command: Gen.Constant(loop),
					minCommands: 1,
					maxCommands: 1,
					model: { initial: () => 0, precondition: () => true, next: (m: number) => m },
					real: {
						setup: Effect.undefined,
						run: () => Effect.fail("boom"),
						observe: () => Effect.undefined,
					},
					check: () => true,
				},
				{ runs: 1, seed: 1 },
			),
		)
		expect(result._tag).toBe("Falsified")
		if (result._tag !== "Falsified") return
		expect(result.failure).toMatchObject({
			error: {
				_tag: "@maple/oracle/CommandsFailure",
				message: expect.stringContaining("[Circular]"),
			},
		})
	})

	it("reports the executed steps and a replay token through assert", async () => {
		await expect(Commands.assert(stack(3), { runs: 200, seed: 3 })).rejects.toThrow(/stack: after \[/)
		await expect(Commands.assert(stack(3), { runs: 200, seed: 3 })).rejects.toThrow(/replay/i)
	})
})
