import { install, type Target } from "./loader.ts"
import { instrument } from "./transform.ts"

export type { Target } from "./loader.ts"
export type { Activation, Snapshot } from "./runtime.ts"
export { poll, type ProbeSource } from "./poll.ts"

/** Install before importing any target modules. The allowlist is local to this process. */
export function installProbes(targets: readonly Target[]) {
	return install(targets, instrument)
}
