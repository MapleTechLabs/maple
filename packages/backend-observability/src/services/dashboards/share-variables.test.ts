import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { interpolatePromqlVariables } from "@maple/query-engine"
import { resolveShareVariables } from "./share-variables"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.result(effect))

const custom = {
	name: "service",
	type: "custom" as const,
	options: [{ value: "frontend" }, { value: "api" }],
}
const textbox = { name: "search", type: "textbox" as const }

it("resolveShareVariables", async () => {
	{
		// honours $__all only when the board offers an All option, as the signed-in board does
		// Not offered: the selection is ignored and the ladder continues to the
		// first option — the filter is never dropped, which is the widening this
		// module exists to prevent. Same outcome as the browser's provider.
		const withoutAll = await run(resolveShareVariables([custom], { service: "$__all" }))
		expect(withoutAll._tag).toBe("Success")
		if (withoutAll._tag === "Success") {
			expect(withoutAll.success.service).toEqual({
				value: "frontend",
				isAll: false,
				options: ["frontend", "api"],
			})
		}

		const withAll = await run(
			resolveShareVariables([{ ...custom, includeAll: true }], { service: "$__all" }),
		)
		expect(withAll._tag).toBe("Success")
		if (withAll._tag === "Success") {
			expect(withAll.success.service).toEqual({
				value: "$__all",
				isAll: true,
				options: ["frontend", "api"],
			})
		}
	}
	{
		// refuses a listed query-variable value that would reshape a clause it lands in
		// Query options are live telemetry, so a quote-bearing span name is a listed
		// option like any other. Membership alone must not let it through.
		const definition = { name: "span", type: "query" as const }
		const template = 'span.name = "$span" AND service.name = "frontend"'
		const options = { span: ["GET /users", 'SELECT "users"'] }

		const reshaping = await run(
			resolveShareVariables([definition], { span: 'SELECT "users"' }, options, [template]),
		)
		expect(reshaping._tag).toBe("Failure")

		const plain = await run(
			resolveShareVariables([definition], { span: "GET /users" }, options, [template]),
		)
		expect(plain._tag).toBe("Success")
	}
	{
		// drops a variable the board does not declare
		// A stale or hand-edited URL should render the dashboard, not 400.
		const result = await run(resolveShareVariables([custom], { removed: "whatever" }))
		expect(result._tag).toBe("Success")
		if (result._tag === "Success") expect(result.success.removed).toBeUndefined()
	}
	{
		// validates a query variable against its resolved option list
		const definition = { name: "env", type: "query" as const }
		const ok = await run(resolveShareVariables([definition], { env: "prod" }, { env: ["prod", "stg"] }))
		expect(ok._tag).toBe("Success")

		const bad = await run(resolveShareVariables([definition], { env: "secret" }, { env: ["prod"] }))
		expect(bad._tag).toBe("Failure")
	}
	{
		// runs the board's ladder: default → All → first option → empty
		const env = { name: "env", type: "query" as const }
		const options = { env: ["prod", "stg"] }

		const first = await run(resolveShareVariables([env], {}, options))
		expect(first._tag).toBe("Success")
		if (first._tag === "Success") {
			expect(first.success.env).toEqual({ value: "prod", isAll: false, options: ["prod", "stg"] })
		}

		const all = await run(resolveShareVariables([{ ...env, includeAll: true }], {}, options))
		expect(all._tag).toBe("Success")
		if (all._tag === "Success") {
			// "All" carries the real option list, so `IN ($env)` expands to it.
			expect(all.success.env).toEqual({ value: "$__all", isAll: true, options: ["prod", "stg"] })
		}

		const byDefault = await run(
			resolveShareVariables([{ ...env, defaultValue: "stg", includeAll: true }], {}, options),
		)
		if (byDefault._tag === "Success") expect(byDefault.success.env?.value).toBe("stg")

		// A default with no data in the window still applies, as on the signed-in board.
		const quiet = await run(resolveShareVariables([{ ...env, defaultValue: "qa" }], {}, options))
		expect(quiet._tag).toBe("Success")
		if (quiet._tag === "Success") expect(quiet.success.env?.value).toBe("qa")

		const empty = await run(resolveShareVariables([env], {}, { env: [] }))
		if (empty._tag === "Success") expect(empty.success.env?.value).toBe("")

		const text = await run(resolveShareVariables([textbox], {}))
		if (text._tag === "Success") expect(text.success.search?.value).toBe("")
	}
	{
		// holds a PromQL widget's regex matcher to the value the viewer was allowed
		const query = 'up{service=~"$service", q=~"$search"}'
		const outside = await run(resolveShareVariables([custom], { service: ".*" }))
		expect(outside._tag).toBe("Failure")

		const allowed = await run(resolveShareVariables([custom, textbox], { service: "api", search: "a.b" }))
		expect(allowed._tag).toBe("Success")
		if (allowed._tag === "Success") {
			// A free-text `.` reaches the matcher as itself, not as "any character".
			expect(interpolatePromqlVariables(query, allowed.success)).toBe(
				'up{service=~"api", q=~"a\\\\.b"}',
			)
		}
	}
})
