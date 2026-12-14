#!/usr/bin/env bun
import { join } from "node:path"
import { Array as Arr, Record as Rec, Number as Num, Predicate } from "effect"
import { checkStyle } from "./ui-runtime.mjs"

type State = Record<string, string | boolean | null>
type Builder = {
	(state: State): string
	readonly variantConfig?:
		| {
				readonly variants: Record<string, Record<string, string>>
				readonly compoundVariants?: ReadonlyArray<Record<string, unknown>>
		  }
		| undefined
}

const isBuilder = (value: unknown): value is Builder =>
	typeof value === "function" && "variantConfig" in value

export function checkVariants(build: Builder, site: string) {
	const config = build.variantConfig
	const singles: State[] = [{}]
	let combinations: State[] = [{}]
	for (const [name, table] of Rec.toEntries(config?.variants ?? {})) {
		// null explicitly suppresses a default. Compound selectors distinguish booleans from strings.
		const values = [
			null,
			...Arr.map(Rec.keys(table), (key) => (key === "true" || key === "false" ? key === "true" : key)),
		]
		// Only motion, interaction variants and compound conditions depend on other choices.
		// Check independent tokens once each instead of multiplying millions of badge selections.
		if (
			Arr.some(config?.compoundVariants ?? [], (entry) => Rec.has(entry, name)) ||
			Arr.some(Rec.values(table), (value) => /:|transition|animate-|duration-/.test(value))
		) {
			combinations = Arr.flatMap(combinations, (state) =>
				Arr.map(values, (value) => ({ ...state, [name]: value })),
			)
		} else {
			for (const value of values) singles.push({ [name]: value })
		}
	}
	const states = [...singles, ...combinations]
	for (const state of states) {
		checkStyle(build(state), "class", "", `${site} ${JSON.stringify(state)}`, (finish) => finish())
	}
	return states.length
}

if (import.meta.main) {
	const root = join(import.meta.dir, "..")
	let checked = 0
	let builders = 0
	for (const file of new Bun.Glob("packages/views/src/kit/**/*.styles.ts").scanSync(root)) {
		const styles: unknown = await import(join(root, file))
		if (!Predicate.isObject(styles)) throw new Error(`Invalid kit style module ${file}`)
		for (const [name, build] of Rec.toEntries(styles)) {
			if (!isBuilder(build)) continue
			checked = Num.sum(checked, checkVariants(build, `${file} ${name}`))
			builders = Num.increment(builders)
		}
	}
	if (builders === 0) throw new Error("No kit variants found")
	console.log(`Checked ${checked} selections across ${builders} kit variant builders.`)
}
