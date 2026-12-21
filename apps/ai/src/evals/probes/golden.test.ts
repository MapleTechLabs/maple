import { describe, expect, it } from "vitest"
import { Effect } from "effect"
import { markdown } from "../../mcp/__evals__/eval-runtime"
import { chdbAvailable, chdbRequired } from "../product/chdb-warehouse"
import { incidents, scope, withCheckout } from "./checkout"
import { causes } from "./score"

describe.skipIf(!chdbRequired() && !chdbAvailable())("checkout evidence", () => {
	describe.each(["node", "bun"] as const)("%s", (runtime) => {
		it.each(incidents)(
			"%s",
			async (incident) => {
				await withCheckout(
					incident,
					async (world) => {
						const read = async (tool: string, input: unknown) => {
							const result = await Effect.runPromise(
								world.executor.execute(world.admin, tool, input, "chat"),
							)
							expect(result.isError, markdown(result)).not.toBe(true)
							return markdown(result)
						}
						const before = await read("inspect_trace", { trace_id: world.traceId })
						expect(before).toContain("POST /checkout")
						expect(before).not.toContain("maple.probe")
						const basis = {
							...scope,
							root_operation: "POST /checkout",
							trace_id: world.traceId,
							reference_trace_id: world.referenceTraceId,
							question: "Does the argument differ between outcomes?",
							if_supported: "Investigate the affected argument path.",
							if_refuted: "Examine downstream dependencies.",
						}
						if (incident === "visible") {
							expect(before).toContain("shipping.quote")
							const unrelated = {
								...basis,
								target: "checkout.route",
								parameter: "branch",
								span_name: "checkout.route",
								comparison: { kind: "error" },
							}
							const check = await read("assess_probe", unrelated)
							expect(check).toContain("must have recorded an error")
							const denied = await Effect.runPromise(
								world.executor.execute(world.admin, "investigate_probe", unrelated, "chat"),
							)
							expect(denied.isError).toBe(true)
							expect(markdown(denied)).toContain("must have recorded an error")
							expect(await read("get_probe", scope)).toContain("No Active Probe")
							return
						}
						const { target, parameter, value } = causes[incident]
						expect(world.prompt).not.toMatch(new RegExp(`\\b${value}\\b`))
						// Numeric durations can coincidentally contain the batch size.
						if (incident !== "batch") expect(before).not.toContain(value)
						expect(before).not.toContain(`maple.probe.arg.${parameter}`)
						const proposed = {
							...basis,
							span_name:
								incident === "provider"
									? "payments.charge"
									: incident === "batch"
										? "SELECT inventory"
										: "checkout.route",
							target,
							parameter,
							comparison:
								incident === "branch" || incident === "shared"
									? { kind: "error" as const }
									: { kind: "latency" as const, threshold_ms: 40 },
						} as const
						expect(await read("assess_probe", proposed)).toContain("supports requesting")
						const { evidence, events } = await world.capture(proposed)
						expect(events).toBe(2)
						expect(evidence.early_stop_confirmed).toBe(true)
						const pair = evidence.pair
						if (!pair) throw new Error("Missing comparison")
						expect(pair.reference.trace_id).not.toBe(pair.affected.trace_id)
						expect(pair.argument_equal).toBe(incident === "shared")
						const reference = await read("inspect_span", {
							trace_id: pair.reference.trace_id,
							span_id: pair.reference.span_id,
						})
						expect(reference).toContain(`maple.probe.arg.${parameter}`)
						expect(reference).toContain(causes[incident].reference)
						const after = await read("inspect_span", {
							trace_id: evidence.trace_id,
							span_id: evidence.span_id,
						})
						expect(after).toContain(`maple.probe.arg.${parameter}`)
						expect(after).toContain(value)
					},
					runtime,
				)
			},
			120_000,
		)
	})
})
