import type { Oracle } from "@maple/oracle"
import type { Schema } from "effect"

export interface Scenario<S extends Schema.Json> {
	readonly model: Oracle.Model<S>
	readonly invariants: Readonly<Record<string, (state: S) => boolean>>
	readonly expected:
		| { readonly states: number; readonly transitions: number }
		| { readonly invariant: string; readonly actions: string }
}
