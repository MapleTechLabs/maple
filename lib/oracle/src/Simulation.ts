/** The Tear CLI imports this module in Bun, outside Vitest. Keep registration out of this entry point. */
import { EffectHostScheduler } from "@anomaly/tear/host/effect"
import { fail, host, test, type Choice, type DeepReadonly, type Host } from "@anomaly/tear/mbt"
import { type Effect, Option } from "effect"
import { firstDifference, show } from "./Diff"

export { choice, fail, g, generated, host, knownBug, test } from "@anomaly/tear/mbt"

/** One real app per trial. Tear controls which runnable fiber resumes and when sleeps finish. */
export const effectHost = <App, Action, Reply, Snapshot, E>(spec: {
	readonly open: (bug: string | undefined) => App
	readonly run: (app: App, action: Action) => Effect.Effect<Reply, E>
	readonly observe: (app: App) => Snapshot
	readonly maxOpsBeforeYield: number
}) =>
	host<{ app: App; scheduler: EffectHostScheduler }, Action, Reply, Snapshot>({
		open: ({ bug }) => ({
			app: spec.open(bug),
			scheduler: new EffectHostScheduler({ maxOpsBeforeYield: spec.maxOpsBeforeYield }),
		}),
		scheduler: ({ scheduler }) => scheduler,
		act: ({ app, scheduler }, action) => scheduler.run(spec.run(app, action)),
		observe: ({ app }) => spec.observe(app),
	})

const mismatch = (id: string, where: string, actual: unknown, expected: unknown) => {
	const diff = firstDifference(actual, expected)
	if (Option.isNone(diff)) return
	const { path, actual: seen, expected: owed } = diff.value
	fail(`${id}${where}${path}`, `expected ${show(owed)}, observed ${show(seen)}`)
}

/**
 * The model sees only the chosen actions. Check its prediction after the host settles each step.
 * With `expectedReply`, each reply is also compared with what the model owed for that action,
 * computed from the state before `step` applies it.
 */
export const simulate = <App, Action, Reply, Snapshot, State>(spec: {
	readonly id: string
	readonly bug: string
	readonly maxSteps: number
	readonly host: Host<App, Action, Reply, Snapshot>
	readonly initial: () => State
	readonly choices: (state: State) => Choice<Action>[]
	readonly step: (state: State, action: Action) => void
	readonly expected: (state: DeepReadonly<State>) => Snapshot
	/** Reads the state before `step`; must not change it. */
	readonly expectedReply?: (state: State, action: Action) => Reply
}) => {
	// Local hosts reply within the step that sent, so the owed reply waits only that long.
	const owed = new Map<string, Reply>()
	return test({
		id: spec.id,
		bug: spec.bug,
		maxSteps: spec.maxSteps,
		hosts: { app: spec.host },
		state: spec.initial,
		choices: (w) => spec.choices(w.state),
		act(w, action: Action) {
			const owes = spec.expectedReply
			const reply =
				owes === undefined ? Option.none() : Option.some(structuredClone(owes(w.state, action)))
			spec.step(w.state, action)
			const sent = w.hosts.app.send(action)
			if (Option.isSome(reply)) owed.set(sent.id, reply.value)
		},
		reply(_w, sent, reply) {
			if (spec.expectedReply === undefined) return
			if (!owed.has(sent.id)) fail(`${spec.id}.reply`, `no owed reply for ${sent.id}`)
			const expected = owed.get(sent.id)
			owed.delete(sent.id)
			mismatch(spec.id, `.reply[step ${sent.step}]`, reply, expected)
		},
		check(w) {
			mismatch(spec.id, "", w.snapshots.app, spec.expected(w.state))
		},
	})
}
