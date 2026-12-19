import { Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import { inputSchemaOf, mapleToolCatalogFor } from "../../mcp/tools/registry"
import type { ArgExpectation, Scalar } from "../targets"
import type { ToolTask } from "./tasks"

const isProperties = Schema.is(
	Schema.Record(Schema.String, Schema.Struct({ enum: Schema.optionalKey(Schema.Array(Schema.Unknown)) })),
)

const valuesOf = (expectation: ArgExpectation): ReadonlyArray<Scalar> => {
	if (typeof expectation !== "object") return [expectation]
	if ("oneOf" in expectation) return expectation.oneOf
	if ("orDefault" in expectation) return [expectation.orDefault]
	return []
}

/** Check the selected tasks before spending any model calls on a stale target. */
export const validateTasks = (tasks: ReadonlyArray<ToolTask>): void => {
	const catalog = new Map(Arr.map(mapleToolCatalogFor("chat"), (entry) => [entry.name, entry]))
	const seen = new Set<string>()
	for (const task of tasks) {
		if (seen.has(task.id)) throw new Error(`Duplicate eval task ${task.id}`)
		seen.add(task.id)
		const lookup = (name: string) => {
			const entry = catalog.get(name)
			if (!entry) throw new Error(`${task.id}: unknown tool ${name}`)
			return entry
		}
		for (const check of task.expect) {
			if (check.kind === "never") Arr.forEach(check.tools, lookup)
			if (check.kind !== "calls") continue
			for (const { tool, args } of check.anyOf) {
				const properties = inputSchemaOf(lookup(tool)).properties
				for (const [key, value] of Rec.toEntries(args ?? {})) {
					if (!isProperties(properties) || !Rec.has(properties, key)) {
						throw new Error(`${task.id}: ${tool} has no parameter ${key}`)
					}
					const allowed = properties[key]?.enum
					if (allowed === undefined) continue
					for (const scalar of valuesOf(value)) {
						if (
							!Arr.some(
								allowed,
								(option) =>
									Str.toLowerCase(String(option)) === Str.toLowerCase(String(scalar)),
							)
						) {
							throw new Error(`${task.id}: ${tool}.${key} has no value ${String(scalar)}`)
						}
					}
				}
			}
		}
	}
}
