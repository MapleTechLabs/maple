import * as Gen from "@maple/oracle/gen"
import { describe, expect, it } from "vitest"
import { asError, stackWithCauses } from "./errors"

/**
 * A Proxy whose traps throw: reading anything off it is an error of its own.
 * Symbol keys pass through, so inspection can read the value’s tags.
 */
const hostileProxy = <T extends Error | Record<string, never>>(target: T): T =>
	new Proxy(target, {
		get: (_inner, key) => {
			if (typeof key === "symbol") return undefined
			throw new Error("get")
		},
		has: (_inner, key) => {
			if (typeof key === "symbol") return false
			throw new Error("has")
		},
		ownKeys: () => {
			throw new Error("ownKeys")
		},
		getPrototypeOf: () => {
			throw new Error("getPrototypeOf")
		},
		getOwnPropertyDescriptor: () => {
			throw new Error("getOwnPropertyDescriptor")
		},
	})

const throwingGetters = Gen.map(Gen.pick(["message", "name", "stack", "cause", "errors"]), (key) => {
	const value = { message: "m" }
	Object.defineProperty(value, key, {
		enumerable: true,
		get: () => {
			throw new Error(key)
		},
	})
	return value
})

/** Anything JavaScript can throw, including the hostile shapes. */
const thrown: Gen.Arbitrary<unknown> = Gen.oneOf(
	Gen.unknownValue,
	Gen.map(Gen.text(), (message) => new Error(message)),
	Gen.map(Gen.text(), (message) => ({ message })),
	Gen.Constant(Object.create(null)),
	Gen.Constant(hostileProxy({})),
	Gen.Constant(hostileProxy(new Error("inner"))),
	throwingGetters,
	Gen.bigint,
	Gen.Constant(Symbol("thrown")),
)

/** An error with a chain of causes, some of them cyclic or hostile. */
const chained: Gen.Arbitrary<Error> = Gen.map(
	Gen.all([Gen.array(thrown, { maxLength: 12 }), Gen.boolean, Gen.array(thrown, { maxLength: 200 })]),
	([causes, cycle, aggregate]) => {
		const root = new Error("root")
		let tail: Error = root
		for (const cause of causes) {
			const next = new Error("wrap", { cause })
			Object.defineProperty(tail, "cause", { value: next, configurable: true })
			tail = next
		}
		if (cycle) Object.defineProperty(tail, "cause", { value: root, configurable: true })
		return Object.assign(root, { errors: aggregate })
	},
)

describe("asError", () => {
	it("is total: any thrown value becomes an Error whose fields are plain strings", () => {
		Gen.assert(thrown, (value) => {
			const error = asError(value)
			expect(error).toBeInstanceOf(Error)
			expect(typeof error.name).toBe("string")
			expect(typeof error.message).toBe("string")
			expect(error.stack === undefined || typeof error.stack === "string").toBe(true)
		})
	})

	it("returns a well-formed Error itself, so its identity and extra fields survive", () => {
		Gen.assert(Gen.text(), (message) => {
			const error = new RangeError(message)
			expect(asError(error)).toBe(error)
		})
	})

	it("never gives a value thrown elsewhere a stack made inside the SDK", () => {
		Gen.assert(Gen.oneOf(Gen.text(), Gen.integer, Gen.dictionary(Gen.text(), Gen.jsonValue)), (value) => {
			expect(asError(value).stack).toBeUndefined()
		})
	})

	it("summarises a plain object by its fields, bounded, never as [object Object]", () => {
		Gen.assert(
			Gen.dictionary(
				Gen.filter(Gen.text({ minLength: 1 }), (key) => key !== "message"),
				Gen.oneOf(Gen.text(), Gen.integer, Gen.boolean),
				{
					minKeys: 1,
				},
			),
			(value) => {
				const message = asError(value).message
				expect(message).not.toBe("[object Object]")
				expect(message.length).toBeLessThanOrEqual(301)
			},
		)
		expect(asError({ code: 1, reason: "busy" }).message).toBe('{"code":1,"reason":"busy"}')
	})
})

describe("stackWithCauses", () => {
	it("is total over cause cycles, hostile causes and huge aggregates, with a bounded chain", () => {
		Gen.assert(chained, (error) => {
			const stack = stackWithCauses(error) ?? ""
			expect((stack.match(/^Caused by:/gm) ?? []).length).toBeLessThanOrEqual(5)
		})
	})

	it("is total when the error itself is a hostile Proxy", () => {
		Gen.assert(Gen.text(), (message) => {
			const proxy = hostileProxy(new Error(message))
			const error = asError(proxy)
			// A copy, not the Proxy (compared by identity: vitest would read the Proxy to print it).
			expect(error === proxy).toBe(false)
			expect(typeof (stackWithCauses(error) ?? "")).toBe("string")
		})
	})
})
