/** The Tear CLI imports this module in Bun, outside Vitest. Keep registration out of this entry point. */
import { EffectHostScheduler } from "@anomaly/tear/host/effect"
import { fail, host, test, type Choice, type DeepReadonly, type Host } from "@anomaly/tear/mbt"
import { type Effect, Option } from "effect"
import { firstDifference, show } from "./Diff"

export { choice, host } from "@anomaly/tear/mbt"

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

/** The model sees only the chosen actions. Check its prediction after the host settles each step. */
export const simulate = <App, Action, Reply, Snapshot, State>(spec: {
	readonly id: string
	readonly bug: string
	readonly maxSteps: number
	readonly host: Host<App, Action, Reply, Snapshot>
	readonly initial: () => State
	readonly choices: (state: State) => Choice<Action>[]
	readonly step: (state: State, action: Action) => void
	readonly expected: (state: DeepReadonly<State>) => Snapshot
}) =>
	test({
		id: spec.id,
		bug: spec.bug,
		maxSteps: spec.maxSteps,
		hosts: { app: spec.host },
		state: spec.initial,
		choices: (w) => spec.choices(w.state),
		act(w, action: Action) {
			spec.step(w.state, action)
			w.hosts.app.send(action)
		},
		check(w) {
			const diff = firstDifference(w.snapshots.app, spec.expected(w.state))
			if (Option.isSome(diff)) {
				const { path, actual, expected } = diff.value
				fail(`${spec.id}${path}`, `expected ${show(expected)}, observed ${show(actual)}`)
			}
		},
	})
