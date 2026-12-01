// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The islands whose Effect UI roots are alive, by island key: shown in an element, or parked
 * (left by a revivable page, kept whole so Back finds it as it was). Mirrors the root's
 * `parkPages`: at most `PARKED_ISLANDS_MAX` parked, newest first, and none from another org.
 * Every operation is synchronous and returns the handles its caller must close.
 */
import { Array as Arr } from "effect"

/** One element showing an island; each mount makes its own, so a late release can tell it lost the island. */
export class IslandOwner {}

/** Like `PARKED_PAGES_MAX` in `page/registry.ts`: each parked island holds its last data. */
export const PARKED_ISLANDS_MAX = 4

interface Entry<Handle> {
	readonly handle: Handle
	readonly orgId: string
	/** The mount showing it, or `null` while parked. */
	owner: IslandOwner | null
}

export class LiveIslands<Handle> {
	private readonly entries = new Map<string, Entry<Handle>>()
	/** Parked keys, newest first. */
	private parked: ReadonlyArray<string> = []

	/** The island under `key`, shown or parked: where the root's events for it go. */
	get(key: string): Handle | undefined {
		return this.entries.get(key)?.handle
	}

	isParked(key: string): boolean {
		return Arr.contains(this.parked, key)
	}

	/** `owner` shows the island under `key` (a revive, or its element drawn again); `undefined` if there is none. */
	take(key: string, owner: IslandOwner): Handle | undefined {
		const entry = this.entries.get(key)
		if (entry === undefined) return undefined
		entry.owner = owner
		this.parked = Arr.filter(this.parked, (parked) => parked !== key)
		return entry.handle
	}

	/**
	 * A fresh island under `key`, shown by `owner`. Returns what to close: an older island under
	 * the same key (the root built a new instance) and every parked island of another org.
	 */
	add(key: string, orgId: string, handle: Handle, owner: IslandOwner): ReadonlyArray<Handle> {
		const replaced = this.remove(key)
		const otherOrg = Arr.filter(this.parked, (parked) => this.entries.get(parked)?.orgId !== orgId)
		const evicted = Arr.flatMap(otherOrg, (parked) => this.remove(parked))
		this.entries.set(key, { handle, orgId, owner })
		return [...replaced, ...evicted]
	}

	/**
	 * `owner`'s element left the document. A revivable island is parked (the oldest beyond the cap
	 * closes); any other closes. Nothing happens when another mount has taken the island since.
	 */
	release(key: string, owner: IslandOwner, isRevivable: boolean): ReadonlyArray<Handle> {
		const entry = this.entries.get(key)
		if (entry === undefined || entry.owner !== owner) return []
		if (!isRevivable) return this.remove(key)
		entry.owner = null
		this.parked = [key, ...Arr.filter(this.parked, (parked) => parked !== key)]
		const overflow = Arr.drop(this.parked, PARKED_ISLANDS_MAX)
		return Arr.flatMap(overflow, (parked) => this.remove(parked))
	}

	private remove(key: string): ReadonlyArray<Handle> {
		const entry = this.entries.get(key)
		this.entries.delete(key)
		this.parked = Arr.filter(this.parked, (parked) => parked !== key)
		return entry === undefined ? [] : [entry.handle]
	}
}
