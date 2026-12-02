// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Runs the Foldkit-era state machines the native root still reuses (the shell's `update`, the toast
 * stack) inside Effect UI: their Commands are plain Effects, so each is parked under an id and the
 * root's `RunBridged` Command runs it by that id. Removed with Foldkit (Z3), once those are ported.
 */
import { Array as Arr, Effect } from "effect"

/** What the bridge needs of a Foldkit Command: its name and its Effect. */
export interface FoldkitCommandLike<A, R> {
	readonly name: string
	readonly effect: Effect.Effect<A, never, R>
}

/** Parked Effects by id, for one message type `M` needing `R`. */
export class ParkedEffects<M, R> {
	private readonly parked = new Map<string, Effect.Effect<M, never, R>>()
	private next = 0

	/** Parks `command`'s Effect, its message mapped to `M`; the id runs it once. */
	park<A>(command: FoldkitCommandLike<A, R>, toMessage: (message: A) => M): string {
		this.next += 1
		const id = `${command.name}:${this.next}`
		this.parked.set(id, Effect.map(command.effect, toMessage))
		return id
	}

	parkAll<A>(
		commands: ReadonlyArray<FoldkitCommandLike<A, R>> | undefined,
		toMessage: (message: A) => M,
	): ReadonlyArray<string> {
		return Arr.map(commands ?? [], (command) => this.park(command, toMessage))
	}

	/** The parked Effect, taken; an id run twice (a replay) never answers again. */
	take(id: string): Effect.Effect<M, never, R> {
		return Effect.suspend(() => {
			const effect = this.parked.get(id)
			this.parked.delete(id)
			return effect ?? Effect.never
		})
	}
}
