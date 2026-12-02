// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Runs the Foldkit-era state machines the native root still reuses (the shell's `update`, the toast
 * stack, the delegated tooltip host) inside Effect UI: their Commands are plain Effects, so each is
 * parked under an id and the root's `RunBridged` Command runs it by that id; their Mounts run as one
 * Effect UI Mount the same way. Removed with Foldkit (Z3), once those modules are ported.
 */
import { Mount } from "@effect/ui"
import { Array as Arr, Effect, Schema, Stream } from "effect"
import type { MountAction } from "foldkit/mount"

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

/** A Foldkit Mount as an Effect UI Mount: its messages mapped to `M`, view-state changes never sent. */
export const makeMountBridge = <M>(name: string) => {
	const parked = new Map<string, MountAction<M>>()
	const RunParkedMount = Mount.makeStream(
		name,
		{ args: { id: Schema.String } },
		(element: Element, { id }): Stream.Stream<M> => {
			const action = parked.get(id)
			return action === undefined ? Stream.empty : action.f(element, Stream.never)
		},
	)
	/** Keyed by `id`: the same id while the element lives keeps its Mount running. */
	return <A>(id: string, action: MountAction<A>, toMessage: (message: A) => M) => {
		parked.set(id, {
			...action,
			f: (element, changes) => Stream.map(action.f(element, changes), toMessage),
		})
		return RunParkedMount({ id })
	}
}
