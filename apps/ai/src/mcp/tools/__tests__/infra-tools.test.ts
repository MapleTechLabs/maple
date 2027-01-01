import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Option, Schema, Array as Arr, String as Str } from "effect"
import { resourceFilterOf, tracesCall } from "../../lib/infra-pivots"
import { DiagnoseServiceOutput, InspectInfraOutput, ListInfraOutput } from "@maple/mcp-outputs"
import type { McpToolResult } from "../types"
import { installFakeWarehouse, restoreWarehouse, type FixtureRule } from "../../__evals__/fake-warehouse"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"
import { INFRA_WORLD, infraFixtureRules } from "../../__evals__/infra-world"

const WINDOW = { start_time: "2026-10-01 06:00:00", end_time: "2026-10-01 12:00:00" }

let rt: EvalRuntime
// The fake client is installed once; a case swaps what it answers by replacing the rules in place.
const rules: Array<FixtureRule> = infraFixtureRules()
beforeAll(() => {
	installFakeWarehouse(rules, undefined, "empty")
	rt = makeEvalRuntime()
})
afterAll(async () => {
	restoreWarehouse()
	await rt.dispose()
})

const call = (name: string, params: Record<string, unknown>): Promise<McpToolResult> =>
	runToolDirect(rt, name, { ...WINDOW, ...params })

const decode = <S extends Schema.Codec<unknown, unknown>>(schema: S, result: McpToolResult) =>
	Schema.decodeSync(schema)(result.structuredContent)

it("list_infra", async () => {
	{
		// gives an overview of every reporting kind, hottest first
		const result = await call("list_infra", {})
		const output = decode(ListInfraOutput, result)
		expect(output.reporting).toEqual(["hosts", "pods", "nodes", "workloads", "containers"])
		const pods = output.sections.find((s) => s.kind === "pods")
		expect(pods?.rows[0]?.name).toBe(INFRA_WORLD.oomPod)
		expect(pods?.summary?.saturated).toBe(1)
		expect(pods?.truncated).toBe(true)
		const text = markdown(result)
		expect(text).toContain("AT LIMIT: memory peaked at 98.00% of limit")
		expect(text).toContain(`inspect_infra kind="pod" name="${INFRA_WORLD.oomPod}"`)
	}
	{
		// narrows pods by namespace and keeps only hot ones
		const output = decode(
			ListInfraOutput,
			await call("list_infra", { kind: "pods", namespace: "shop", status: "hot" }),
		)
		const names = Arr.map(Arr.getUnsafe(output.sections, 0)?.rows, (r) => r.name) ?? []
		expect(names[0]).toBe(INFRA_WORLD.oomPod)
		expect(Arr.every(names, (name) => Str.startsWith("checkout-")(name))).toBe(true)
	}
	{
		// reads a singular kind as its plural
		const output = decode(ListInfraOutput, await call("list_infra", { kind: "host" }))
		expect(output.kind).toBe("hosts")
	}
	{
		// leaves kinds out of an overview when they cannot apply the filter
		const output = decode(ListInfraOutput, await call("list_infra", { node: INFRA_WORLD.hotNode }))
		expect(Arr.map(output.sections, (s) => s.kind)).toEqual(["pods", "nodes"])
		expect(
			Arr.every(Arr.getUnsafe(output.sections, 0)?.rows, (r) => r.node === INFRA_WORLD.hotNode),
		).toBe(true)
	}
	{
		// shows pod restarts in the pod list
		const output = decode(ListInfraOutput, await call("list_infra", { kind: "pods" }))
		expect(output.sections[0]?.rows.find((r) => r.name === INFRA_WORLD.oomPod)?.restarts).toBe(1)
	}
	{
		// keys pod restarts by namespace as well as name
		rules.unshift({
			match: (sql) => Str.includes(" AS totalRestarts")(sql),
			rows: [
				{
					namespace: "shop",
					podName: INFRA_WORLD.oomPod,
					containerName: "checkout",
					restarts: 1,
					totalRestarts: 3,
					lastTerminatedReason: "",
				},
				{
					namespace: "staging",
					podName: INFRA_WORLD.oomPod,
					containerName: "checkout",
					restarts: 7,
					totalRestarts: 9,
					lastTerminatedReason: "",
				},
			],
		})
		const output = decode(ListInfraOutput, await call("list_infra", { kind: "pods" }))
		rules.shift()
		expect(output.sections[0]?.rows.find((r) => r.name === INFRA_WORLD.oomPod)?.restarts).toBe(1)
	}
	{
		// lists only pods without limits
		const output = decode(
			ListInfraOutput,
			await call("list_infra", { kind: "pods", status: "no_limits" }),
		)
		expect(Arr.map(Arr.getUnsafe(output.sections, 0)?.rows, (r) => r.name).sort()).toEqual([
			"otel-agent-q4w9e",
			"otel-agent-x8k2l",
		])
	}
	{
		// flags workloads that set no limits
		const result = await call("list_infra", { kind: "workloads", workload_kind: "daemonset" })
		const row = decode(ListInfraOutput, result).sections[0]?.rows[0]
		expect(row?.name).toBe(INFRA_WORLD.unboundedWorkload)
		expect(row?.unbounded).toBe(true)
		expect(markdown(result)).toContain("no limits")
	}
	{
		// refuses a filter hosts do not carry, instead of listing every host
		const result = await call("list_infra", { kind: "hosts", namespace: "shop" })
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("Hosts cannot be filtered by namespace")
	}
	{
		// reads past the page before ranking nodes, which the query returns newest first
		const seen: Array<string> = []
		rules.unshift({
			match: (sql) => {
				seen.push(sql)
				return false
			},
			rows: [],
		})
		await call("list_infra", { kind: "nodes", limit: 5 })
		rules.shift()
		expect(Arr.some(seen, (sql) => /k8s\.node\.[\s\S]*LIMIT 500\b/.test(sql))).toBe(true)
	}
	{
		// says which kinds report when the asked-for kind does not
		rules.unshift({ match: (sql) => Str.includes(" AS surface")(sql), rows: [{ surface: "hosts" }] })
		const text = markdown(await call("list_infra", { kind: "pods" }))
		rules.shift()
		expect(text).toContain("No pods report metrics in this window. Reporting: hosts.")
	}
})

describe("inspect_infra", () => {
	it("finds the time a pod peaked against its memory limit", async () => {
		{
			const output = decode(
				InspectInfraOutput,
				await call("inspect_infra", { kind: "pod", name: INFRA_WORLD.oomPod }),
			)
			expect(output.found).toBe(true)
			expect(output.entity?.workload).toBe("checkout")
			const memory = output.series.find((s) => Str.startsWith("memory")(s.label))
			expect(memory?.max).toBeCloseTo(0.98, 2)
			expect(memory?.maxAt.startsWith("2026-10-01 10:")).toBe(true)
		}
		{
			// resolves a workload without its kind and lists its pods
			const result = await call("inspect_infra", { kind: "workload", name: "checkout" })
			const output = decode(InspectInfraOutput, result)
			expect(output.entity?.workloadKind).toBe("deployment")
			expect(output.children?.rows.map((r) => r.name)).toContain(INFRA_WORLD.oomPod)
			expect(markdown(result)).toContain('attribute_key="k8s.deployment.name"')
		}
		{
			// reads host CPU as 1 - idle and lists the host's containers
			const output = decode(
				InspectInfraOutput,
				await call("inspect_infra", { kind: "host", name: INFRA_WORLD.hotHost }),
			)
			const cpu = output.series.find((s) => s.label === "cpu busy")
			expect(cpu?.avg).toBeGreaterThan(0.85)
			expect(output.children?.rows[0]?.name).toBe(INFRA_WORLD.hotContainer)
			expect(output.details?.["disk /var/lib/docker"]).toContain("93.00% full at most")
		}
		{
			// compares a node with its peers and reports real allocatable capacity
			const result = await call("inspect_infra", {
				kind: "nodes",
				name: INFRA_WORLD.hotNode,
				cluster: INFRA_WORLD.cluster,
			})
			const output = decode(InspectInfraOutput, result)
			expect(output.kind).toBe("node")
			expect(output.entity?.cluster).toBe(INFRA_WORLD.cluster)
			expect(output.details?.["other nodes (CPU cores, avg)"]).toContain("ip-10-0-3-21")
			expect(output.details?.["CPU allocatable"]).toContain("3.92 cores")
			expect(output.details?.["memory allocatable"]).toContain("14.6 GiB")
			expect(output.details?.["capacity"]).toBeUndefined()
			const text = markdown(result)
			expect(text).toContain(`Cluster: ${INFRA_WORLD.cluster}`)
			expect(text).toContain(
				String.raw`search_logs attribute_filters="[{\"key\":\"k8s.node.name\",\"value\":\"${INFRA_WORLD.hotNode}\",\"scope\":\"resource\"},{\"key\":\"k8s.cluster.name\",\"value\":\"${INFRA_WORLD.cluster}\",\"scope\":\"resource\"}]"`,
			)
		}
		{
			// looks for a missing pod in the same window, among the ended ones too
			const text = markdown(await call("inspect_infra", { kind: "pod", name: "gone-7f9c" }))
			expect(text).toContain(
				`list_infra kind="pods" search="gone-7f9c" include_ended=true start_time="${WINDOW.start_time}" end_time="${WINDOW.end_time}"`,
			)
		}
		{
			// returns not found when inspect_infra filters a node to another cluster
			const output = decode(
				InspectInfraOutput,
				await call("inspect_infra", {
					kind: "node",
					name: INFRA_WORLD.hotNode,
					cluster: "other-cluster",
				}),
			)
			expect(output.found).toBe(false)
		}
		{
			// carries the cluster on list_infra node drill-down calls
			const text = markdown(await call("list_infra", { kind: "nodes", sort: "cpu" }))
			expect(text).toContain(
				`inspect_infra kind="node" name="${INFRA_WORLD.hotNode}" cluster="${INFRA_WORLD.cluster}"`,
			)
		}
		{
			// calls out a drop after a memory peak with the actual termination reason
			const text = markdown(await call("inspect_infra", { kind: "pod", name: INFRA_WORLD.oomPod }))
			expect(text).toContain("then fell to")
			expect(text).toContain("OOMKilled")
			expect(text).not.toContain("the termination reason is not collected")
		}
	})

	it("offers the traces, services and logs of a pod with its resource filter filled in", async () => {
		{
			const text = markdown(await call("inspect_infra", { kind: "pod", name: INFRA_WORLD.oomPod }))
			const filter = `attribute_key="k8s.pod.name" attribute_value="${INFRA_WORLD.oomPod}"`
			expect(text).toContain(`search_traces ${filter} start_time="${WINDOW.start_time}"`)
			expect(text).toContain(`query_data source="traces" kind="breakdown" group_by="service" ${filter}`)
			expect(text).toContain(`query_data source="logs" kind="timeseries" group_by="severity" ${filter}`)
			// The log entries themselves, on the pod and its namespace.
			expect(text).toContain(
				String.raw`search_logs attribute_filters="[{\"key\":\"k8s.pod.name\",\"value\":\"${INFRA_WORLD.oomPod}\",\"scope\":\"resource\"},{\"key\":\"k8s.namespace.name\",\"value\":\"shop\",\"scope\":\"resource\"}]" start_time="${WINDOW.start_time}"`,
			)
			// The same pod name can exist in another namespace: the query_data calls add it too.
			expect(text).toContain(
				String.raw`attribute_filters="[{\"key\":\"k8s.namespace.name\",\"value\":\"shop\",\"scope\":\"resource\"}]"`,
			)
			expect(text).toContain(
				"matches this name in every namespace; the calls below add k8s.namespace.name",
			)
			// The reason names the peak, so the agent knows which part of the window to read.
			expect(text).toContain("traces of spans that ran on this pod around the memory % of limit peak")
		}
		{
			// names a host, a node and a container by their own resource attribute
			const host = markdown(await call("inspect_infra", { kind: "host", name: INFRA_WORLD.hotHost }))
			expect(host).toContain(
				`search_traces attribute_key="host.name" attribute_value="${INFRA_WORLD.hotHost}"`,
			)
			const node = markdown(await call("inspect_infra", { kind: "node", name: INFRA_WORLD.hotNode }))
			expect(node).toContain(
				`search_traces attribute_key="k8s.node.name" attribute_value="${INFRA_WORLD.hotNode}"`,
			)
			expect(node).toContain("services running on this node, by span count")
			const container = markdown(
				await call("inspect_infra", { kind: "container", name: INFRA_WORLD.hotContainer }),
			)
			// The collector reported this container's id, which does not repeat across hosts as a name does.
			expect(container).toContain(
				'search_traces attribute_key="container.id" attribute_value="c0ffee9"',
			)
			expect(container).not.toContain('attribute_key="container.name"')
		}
		{
			// falls back to a container's name and host when no id was reported
			const named = Option.getOrThrow(
				resourceFilterOf({ kind: "container", name: "web", host: "docker-01", details: {} }),
			)
			expect
				.soft([named.key, named.value, named.within?.key, named.within?.value])
				.toEqual(["container.name", "web", "host.name", "docker-01"])
			const identified = Option.getOrThrow(
				resourceFilterOf({
					kind: "container",
					name: "web",
					host: "docker-01",
					details: { "container id": "abc123" },
				}),
			)
			expect
				.soft([identified.key, identified.value, identified.within])
				.toEqual(["container.id", "abc123", undefined])
		}
		{
			// offers the traces of the hot pod a list flags, and none in an overview
			const flagged = markdown(await call("list_infra", { kind: "pods", status: "at_limit" }))
			expect(flagged).toContain(
				`search_traces attribute_key="k8s.pod.name" attribute_value="${INFRA_WORLD.oomPod}"`,
			)
			// A list has no narrowed call after this one, so it points at the tool that has them.
			expect(flagged).toContain("inspect_infra on it gives calls narrowed by k8s.namespace.name")
			expect(flagged).not.toContain("the calls below add")
			// inspect_infra carries a node's cluster, so a node row points at inspect_infra for narrowed calls.
			const node = Option.map(
				resourceFilterOf({ kind: "node", name: INFRA_WORLD.hotNode, cluster: INFRA_WORLD.cluster }),
				(filter) => tracesCall(filter, WINDOW, "traces").why,
			)
			expect(Option.getOrNull(node)).toBe(
				"traces (matches this name in every cluster; inspect_infra on it gives calls narrowed by k8s.cluster.name)",
			)
			expect(markdown(await call("list_infra", { limit: 4 }))).not.toContain("search_traces")
			// A container row has a name that repeats across hosts and no id: no traces call from the list.
			expect(markdown(await call("list_infra", { kind: "containers" }))).not.toContain("search_traces")
		}
		{
			// points at list_infra when the name does not exist
			const result = await call("inspect_infra", { kind: "pod", name: "checkout-typo" })
			expect(decode(InspectInfraOutput, result).found).toBe(false)
			expect(markdown(result)).toContain('list_infra kind="pods" search="checkout-typo"')
		}
	})
})

it("diagnose_service", async () => {
	{
		// shows the workload and pods a service runs on
		const result = await call("diagnose_service", { service: "checkout" })
		const output = decode(DiagnoseServiceOutput, result)
		expect(output.infrastructure?.workloads[0]?.name).toBe("checkout")
		expect(output.infrastructure?.pods[0]?.name).toBe(INFRA_WORLD.oomPod)
		expect(markdown(result)).toContain(`inspect_infra kind="pod" name="${INFRA_WORLD.oomPod}"`)
		// the next call looks at the window that was diagnosed, not its own default
		expect(markdown(result)).toContain(
			`service_map service="checkout" start_time="${output.timeRange.start}" end_time="${output.timeRange.end}"`,
		)
	}
	{
		// the dashboard link opens on the environment that was diagnosed
		const everywhere = markdown(await call("diagnose_service", { service: "checkout" }))
		const production = markdown(
			await call("diagnose_service", { service: "checkout", environment: "production" }),
		)
		expect(everywhere).toContain("/services/checkout?startTime=")
		expect(everywhere).not.toContain("environments=")
		expect(production).toContain("&environments=%5B%22production%22%5D")
		// pod metrics are not split by environment, so a scoped diagnosis says so
		expect(production).toContain("cover every environment")
		expect(everywhere).not.toContain("cover every environment")
	}
	{
		// omits infrastructure for a service with no Kubernetes context
		const output = decode(DiagnoseServiceOutput, await call("diagnose_service", { service: "cron" }))
		expect(output.infrastructure).toBeUndefined()
		expect(output.infrastructureError).toBeUndefined()
	}
	{
		// says "no limit" only for a workload whose pods were seen, "no data" for one without pod metrics
		const workload = {
			serviceName: "checkout",
			workloadKind: "deployment",
			namespace: "shop",
			clusterName: "",
			avgCpuLimitUtilization: null,
			avgMemoryLimitUtilization: null,
		}
		rules.unshift({
			match: (sql) => Str.includes("avgCpuLimitUtilization")(sql),
			rows: [
				{ ...workload, workloadName: "seen", podCount: 2 },
				{ ...workload, workloadName: "unseen", podCount: 0 },
			],
		})
		const text = markdown(await call("diagnose_service", { service: "checkout" }))
		rules.shift()
		expect(text).toMatch(/deployment\/seen \| shop \| 2 \| no limit \| no limit/)
		expect(text).toMatch(/deployment\/unseen \| shop \| 0 \| no data \| no data/)
	}
})
