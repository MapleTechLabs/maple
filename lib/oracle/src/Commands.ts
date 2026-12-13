/**
 * Model-based stateful testing: generate command sequences, run each against a fresh real system
 * and a model, and shrink a failing sequence. No Vitest import, so Bun tests can use it too.
 */
import { Arbitrary, Array as Arr, Cause, Effect, Result, Schema, type Scope } from "effect"
import { show } from "./Diff"

export interface Spec<Cmd, M, Real, Reply, Snapshot, E, R> {
	readonly id: string
	/** One command. Sequences are arrays of these, shrunk by removing blocks and shrinking members. */
	readonly command: Arbitrary.Arbitrary<Cmd>
	readonly minCommands?: number
	/** Default 20. */
	readonly maxCommands?: number
	readonly model: {
		readonly initial: () => M
		/** A command whose precondition fails is skipped, also when a shrunk sequence replays. */
		readonly precondition: (model: M, command: Cmd) => boolean
		readonly next: (model: M, command: Cmd) => M
	}
	readonly real: {
		/** A fresh real system per sequence. Its scope closes after the sequence, pass or fail. */
		readonly setup: Effect.Effect<Real, E, R | Scope.Scope>
		/** Receives the model from before the command. */
		readonly run: (real: Real, command: Cmd, model: M) => Effect.Effect<Reply, E, R>
		readonly observe: (real: Real) => Effect.Effect<Snapshot, E, R>
		/** Runs after the last command with the final model, for example to stop what is left. */
		readonly finish?: (real: Real, model: M) => Effect.Effect<void, E, R>
	}
	/** Judges one step with the model after the command. Return false, fail or throw to reject it. */
	readonly check: (model: M, reply: Reply, snapshot: Snapshot, command: Cmd) => boolean | void
}

export class CommandsFailure extends Schema.TaggedError<CommandsFailure>()("@maple/oracle/CommandsFailure", {
	message: Schema.String,
}) {}

/** One sequence: preconditions filter, each step checked, the whole failure typed so it shrinks. */
const runSequence = <Cmd, M, Real, Reply, Snapshot, E, R>(
	spec: Spec<Cmd, M, Real, Reply, Snapshot, E, R>,
	commands: ReadonlyArray<Cmd>,
) =>
	Effect.suspend(() => {
		const executed: Cmd[] = []
		// Total formatting (`show` and a guarded `Cause.pretty`), so every failure stays typed and shrinks.
		const describe = (cause: Cause.Cause<unknown>) =>
			new CommandsFailure({
				message: `${spec.id}: after [${Arr.join(Arr.map(executed, show), ", ")}]\n${Result.getOrElse(
					Result.try(() => Cause.pretty(cause)),
					() => "<unprintable cause>",
				)}`,
			})
		const step = (real: Real) => (model: M, command: Cmd) =>
			Effect.gen(function* () {
				if (!spec.model.precondition(model, command)) return model
				executed.push(command)
				const reply = yield* spec.real.run(real, command, model)
				const after = spec.model.next(model, command)
				const snapshot = yield* spec.real.observe(real)
				const verdict = spec.check(after, reply, snapshot, command)
				if (verdict === false)
					return yield* new CommandsFailure({
						message: `check rejected ${show(command)}: model ${show(after)}, reply ${show(reply)}, observed ${show(snapshot)}`,
					})
				return after
			})
		return Effect.scoped(
			Effect.gen(function* () {
				const real = yield* spec.real.setup
				const model = yield* Effect.reduce(commands, spec.model.initial, step(real))
				if (spec.real.finish !== undefined) yield* spec.real.finish(real, model)
				return true
			}),
		).pipe(Effect.catchCause((cause) => Effect.fail(describe(cause))))
	})

/** Every generated sequence, as Effect's checker reports it (seed, shrunk sequence, replay token). */
export const check = <Cmd, M, Real, Reply, Snapshot, E, R>(
	spec: Spec<Cmd, M, Real, Reply, Snapshot, E, R>,
	options?: Arbitrary.CheckOptions,
) =>
	Arbitrary.checkEffect(
		Arbitrary.array(spec.command, {
			minLength: spec.minCommands ?? 0,
			maxLength: spec.maxCommands ?? 20,
		}),
		(commands) => runSequence(spec, commands),
		options,
	)

/** Rejects with the formatted failure, including the replay token to pass back as `replay`. */
export const assert = async <Cmd, M, Real, Reply, Snapshot, E>(
	spec: Spec<Cmd, M, Real, Reply, Snapshot, E, never>,
	options?: Arbitrary.CheckOptions,
) => {
	const result = await Effect.runPromise(check(spec, options))
	if (result._tag !== "Passed") throw new Error(Arbitrary.formatCheckFailure(result) ?? result._tag)
}

/** Registers one test with the runner's `it` (Vitest or Bun). */
export const test = <Cmd, M, Real, Reply, Snapshot, E>(
	it: (name: string, run: () => Promise<void>, timeout?: number) => void,
	spec: Spec<Cmd, M, Real, Reply, Snapshot, E, never>,
	options?: Arbitrary.CheckOptions & { readonly timeout?: number },
) => it(spec.id, () => assert(spec, options), options?.timeout)
