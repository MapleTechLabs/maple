import { describe, expect, it } from "vitest"
import { Effect, Exit, Order, Schema, Array as Arr, Record as Rec } from "effect"
import { inputSchemaOf, mapleCallEntries, mapleToolCatalog, readToolCall } from "./registry"
import * as P from "../lib/params"
import { DATA_SOURCE_TOOLS } from "./types"
import { TOOL_NAME_ALIASES, type ToolNameAlias } from "./tool-name-aliases"

describe("toInputSchema nullable-union collapse", () => {
	// The invariant `collapseNullableUnions` depends on. `Schema.optional(X)` types
	// as `X | undefined` and REJECTS an explicit null, but renders a JSON `null`
	// branch — so collapsing it makes the published schema match the decoder. A
	// `Schema.NullOr` parameter would render identically while genuinely accepting
	// null, and would be wrongly narrowed. If this ever fails, make the collapse
	// selective before trusting it again.
	it("no REQUIRED tool parameter carries a null branch", () => {
		// An optional parameter's null branch is the artifact being removed: absence
		// and null mean the same thing there, so collapsing is safe. A REQUIRED one
		// would be a real `Schema.NullOr` — null is a value it accepts — and
		// collapsing that would narrow the contract. None exist today; this fails if
		// one is ever added.
		const nullableRequired: string[] = []
		for (const definition of mapleCallEntries) {
			const document = Schema.toJsonSchemaDocument(definition.schema)
			const schema = document.schema as {
				required?: ReadonlyArray<string>
				properties?: Record<string, { anyOf?: ReadonlyArray<{ type?: string }> }>
			}
			for (const name of schema.required ?? []) {
				const branches = schema.properties?.[name]?.anyOf ?? []
				if (Arr.some(branches, (branch) => branch.type === "null")) {
					nullableRequired.push(`${definition.name}.${name}`)
				}
			}
		}
		expect(nullableRequired).toEqual([])
	})
})

describe("P.optionalNumber", () => {
	const schema = Schema.Struct({ p: P.optionalNumber("a duration in ms") })
	const decode = (p: unknown) => Effect.runSyncExit(Schema.decodeUnknownEffect(schema)({ p }))
	const accepts = (p: unknown) => {
		const exit = decode(p)
		return Exit.isSuccess(exit) ? (exit.value as { p?: number }).p : "REJECTED"
	}

	it("rejects non-finite numbers and non-numeric types", () => {
		for (const value of [Number.POSITIVE_INFINITY, Number.NaN, null, true, {}]) {
			expect.soft(accepts(value)).toBe("REJECTED")
		}

		// These strings are read by a model mid-tool-call and are its only chance to
		// self-correct, so a rejection has to name the fix. The blank case originally
		// rendered as the useless `Expected <filter>`.
		// explains how to correct a rejected value
		const message = (p: unknown) => {
			const exit = decode(p)
			return Exit.isFailure(exit) ? String(exit.cause) : "ACCEPTED"
		}
		expect.soft(message("")).toContain("omit the parameter")
		expect.soft(message("   ")).toContain("omit the parameter")
		expect.soft(message("soon")).toContain("Expected a finite number")
		expect.soft(message("")).not.toContain("<filter>")

		// Absence still means absence — the leniency is about encoding, not presence.
		// leaves an omitted parameter omitted
		expect.soft(Effect.runSync(Schema.decodeEffect(schema)({}))).toEqual({})
	})
})

describe("enum values as models spell them", () => {
	const feedback = (kind: string) =>
		readToolCall("send_maple_feedback", { kind, summary: "s", reason: "r" })

	it("reads a declared alias as its target", () => {
		expect(feedback("docs")?.args.kind).toBe("documentation")
		expect(feedback("bug_report")?.args.kind).toBe("bug")
		expect(feedback("enhancement")?.decodes).toBe(true)
	})
})

describe("data source tools", () => {
	it("are all hidden from an org without data sources", () => {
		const scoped = Arr.map(
			Arr.filter(mapleToolCatalog, (tool) =>
				Arr.ensure(tool.scopeFamily ?? []).includes("data_sources"),
			),
			(tool) => tool.name,
		)
		expect(Arr.sort(scoped, Order.String)).toEqual(Arr.sort([...DATA_SOURCE_TOOLS], Order.String))
	})
})

describe("tool families", () => {
	const family = mapleToolCatalog.find((tool) => tool.name === "manage_slo")
	const Published = Schema.Struct({
		required: Schema.Array(Schema.String),
		properties: Schema.Record(
			Schema.String,
			Schema.Struct({
				enum: Schema.optionalKey(Schema.Array(Schema.String)),
				description: Schema.String,
			}),
		),
	})
	const published = Schema.decodeUnknownSync(Published)(family === undefined ? {} : inputSchemaOf(family))

	it("publish one tool whose only required parameter is the action", () => {
		expect.soft(published.required).toEqual(["action"])
		expect.soft(published.properties.action?.enum).toEqual(["create", "update", "delete"])

		// publish each parameter once, saying which actions take it
		expect.soft(published.properties.confirm?.description).toMatch(/^\(delete\) /)
		expect.soft(published.properties.window_days?.description).toMatch(/^\(create, update\) /)
		// The same name with a different meaning per action keeps each action's words.
		expect
			.soft(published.properties.name?.description)
			.toBe("create: A label for the SLO, unique among the org's SLOs; update: A new name")

		// say in the description what each action cannot go without
		expect.soft(family?.description).toContain("- action=create: ")
		expect.soft(family?.description).toContain("Requires name, service, sli, target_percent.")
		expect.soft(family?.description).toContain("Requires slo, confirm.")

		// give every retired name a tool, and an action of it where it names one
		const aliases: Readonly<Record<string, ToolNameAlias>> = TOOL_NAME_ALIASES
		const broken = Arr.filter(Rec.toEntries(aliases), ([, alias]) => {
			const tool = mapleToolCatalog.find((candidate) => candidate.name === alias.tool)
			const action = alias.args?.action
			return (
				tool === undefined ||
				(action !== undefined && !Arr.some(tool.actions ?? [], (entry) => entry.action === action))
			)
		})
		expect.soft(Arr.map(broken, ([name]) => name)).toEqual([])
	})
})
