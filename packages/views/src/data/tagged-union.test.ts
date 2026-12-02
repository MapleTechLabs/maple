import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { defineMessageUnion, defineTaggedUnion, taggedStruct } from "./tagged-union"

const Row = Schema.Struct({ id: Schema.String, value: Schema.Number })
const Child = defineMessageUnion({ Clicked: { id: Schema.String } })
const Message = defineMessageUnion({
	UpdatedRows: { rows: Schema.Array(Row) },
	GotChildMessage: { message: Child },
	Renamed: { name: Schema.String },
	Closed: {},
})

describe("tagged union constructors", () => {
	// Live-sync rows must keep their identity, or reference caches downstream never hit.
	it("a message keeps the caller's array and rows by reference", () => {
		const rows = [
			{ id: "a", value: 1 },
			{ id: "b", value: 2 },
		]
		const message = Message.UpdatedRows({ rows })
		expect(message.rows).toBe(rows)
		expect(message.rows[1]).toBe(rows[1])
		expect(message._tag).toBe("UpdatedRows")
	})

	it("a wrapped child message is the child itself", () => {
		const child = Child.Clicked({ id: "row-1" })
		expect(Message.GotChildMessage({ message: child }).message).toBe(child)
	})

	it("a payload that does not match its schema is refused", () => {
		const rows = [{ id: "a", value: "one" }]
		// @ts-expect-error: the wrong field type is the point of the test.
		expect(() => Message.UpdatedRows({ rows })).toThrow()
	})

	it("builds plain tagged values, with or without fields", () => {
		expect(Message.Renamed({ name: "orders" })).toEqual({ _tag: "Renamed", name: "orders" })
		expect(Message.Closed()).toEqual({ _tag: "Closed" })
		expect(taggedStruct("Idle")()).toEqual({ _tag: "Idle" })
	})

	it("each variant is its schema and the union decodes and matches", () => {
		const Edit = defineTaggedUnion({ Idle: {}, Editing: { draft: Schema.String } })
		const decode = Schema.decodeUnknownSync(Edit)
		expect(decode({ _tag: "Editing", draft: "x" })).toEqual(Edit.Editing({ draft: "x" }))
		expect(() => decode({ _tag: "Editing" })).toThrow()
		expect(Schema.is(Edit.Idle)({ _tag: "Idle" })).toBe(true)
		const label = Edit.match({ Idle: () => "idle", Editing: ({ draft }) => draft })
		expect(label(Edit.Editing({ draft: "y" }))).toBe("y")
	})
})
