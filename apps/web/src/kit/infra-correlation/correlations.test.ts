import { assert, describe, expect, it } from "vitest"
import { getActiveInfraCorrelations } from "./correlations"
import { requestsOf } from "./update"
import { correlationHref } from "./view"
import { Array as Arr } from "effect"

describe("getActiveInfraCorrelations", () => {
	it("returns no groups for empty/missing resource attributes", () => {
		expect.soft(getActiveInfraCorrelations(null)).toEqual([])
		expect.soft(getActiveInfraCorrelations(undefined)).toEqual([])
		expect.soft(getActiveInfraCorrelations({})).toEqual([])
		expect.soft(getActiveInfraCorrelations({ "service.name": "checkout" })).toEqual([])

		// treats empty-string identity values as absent
		// Warehouse resource maps default missing keys to "" — must not surface a
		// group that would query/link to an empty identifier.
		expect
			.soft(
				getActiveInfraCorrelations({
					"k8s.pod.name": "",
					"k8s.node.name": "",
					"host.name": "",
				}),
			)
			.toEqual([])

		{
			// detects a pod and builds a namespaced deep-link
			const [pod] = getActiveInfraCorrelations({
				"k8s.pod.name": "checkout-7c9f",
				"k8s.namespace.name": "prod",
			})
			assert.isDefined(pod)
			expect(pod.kind).toBe("pod")
			expect(pod.identifier).toBe("checkout-7c9f")
			expect(pod).toMatchObject({ namespace: "prod" })
		}
		{
			// leaves namespace undefined when none is present
			const [pod] = getActiveInfraCorrelations({ "k8s.pod.name": "checkout-7c9f" })
			assert.isDefined(pod)
			expect(pod.kind).toBe("pod")
			expect(pod).toMatchObject({ namespace: undefined })
		}
		{
			// detects a node with optional cluster and threads cluster into href and series requests
			const [unscoped] = getActiveInfraCorrelations({ "k8s.node.name": "ip-10-0-1-5" })
			assert.isDefined(unscoped)
			expect(unscoped).toMatchObject({
				kind: "node",
				identifier: "ip-10-0-1-5",
				cluster: undefined,
			})
			expect(correlationHref(unscoped)).toBe("/infra/kubernetes/nodes/ip-10-0-1-5")

			const [scoped] = getActiveInfraCorrelations({
				"k8s.node.name": "ip-10-0-1-5",
				"k8s.cluster.name": "prod-eu",
			})
			assert.isDefined(scoped)
			expect(scoped).toMatchObject({
				kind: "node",
				identifier: "ip-10-0-1-5",
				cluster: "prod-eu",
			})
			expect(correlationHref(scoped)).toBe("/infra/kubernetes/nodes/ip-10-0-1-5?cluster=prod-eu")
			const requests = requestsOf([scoped], {
				startTime: "2026-10-01 00:00:00",
				endTime: "2026-10-01 01:00:00",
			})
			expect(
				Arr.every(requests, (r) => r.request._tag === "node" && r.request.clusterName === "prod-eu"),
			).toBe(true)
		}
		{
			// detects a host
			const groups = getActiveInfraCorrelations({ "host.name": "ip-10-0-1-5.ec2.internal" })
			expect.soft(groups).toHaveLength(1)
			expect.soft(groups[0]).toMatchObject({
				kind: "host",
				identifier: "ip-10-0-1-5.ec2.internal",
			})
		}
		{
			// emits both Pod and Node groups in order for a k8s span
			const groups = getActiveInfraCorrelations({
				"k8s.pod.name": "checkout-7c9f",
				"k8s.namespace.name": "prod",
				"k8s.node.name": "ip-10-0-1-5",
			})
			expect.soft(Arr.map(groups, (g) => g.kind)).toEqual(["pod", "node"])
		}
	})

	it("passes identifiers and namespaces through raw (Link owns URL encoding)", () => {
		{
			// The deep-link is built by CorrelationLink via TanStack <Link>, which
			// encodes params itself — the detector must not pre-encode.
			const [pod] = getActiveInfraCorrelations({
				"k8s.pod.name": "weird/pod name",
				"k8s.namespace.name": "team a/b",
			})
			assert.isDefined(pod)
			expect(pod.identifier).toBe("weird/pod name")
			expect(pod).toMatchObject({ namespace: "team a/b" })
		}
		{
			// detects a Docker container and carries the host for the deep-link
			const groups = getActiveInfraCorrelations({
				"container.name": "redis",
				"host.name": "docker-host-1",
			})
			expect.soft(Arr.map(groups, (g) => g.kind)).toEqual(["container", "host"])
			expect.soft(groups[0]).toMatchObject({
				kind: "container",
				identifier: "redis",
				hostName: "docker-host-1",
			})
		}
		{
			// suppresses the container group on k8s records — kubeletstats rows also carry container.name
			const groups = getActiveInfraCorrelations({
				"container.name": "app",
				"k8s.pod.name": "checkout-7c9f",
				"k8s.node.name": "ip-10-0-1-5",
			})
			expect.soft(Arr.map(groups, (g) => g.kind)).toEqual(["pod", "node"])
		}

		// treats an empty container.name as absent
		expect.soft(getActiveInfraCorrelations({ "container.name": "" })).toEqual([])

		{
			// suppresses the container group when a non-docker runtime is declared
			// containerd/cri-o records have no docker_stats metrics — the group would
			// be a stack of empty charts.
			const groups = getActiveInfraCorrelations({
				"container.name": "app",
				"container.runtime": "containerd",
				"host.name": "node-1",
			})
			expect.soft(Arr.map(groups, (g) => g.kind)).toEqual(["host"])
		}
		{
			// keeps the container group when container.runtime is docker
			const groups = getActiveInfraCorrelations({
				"container.name": "app",
				"container.runtime": "docker",
			})
			expect.soft(Arr.map(groups, (g) => g.kind)).toEqual(["container"])
		}
	})

	/**
	 * Semconv v1.37.0 renamed the key. Reading only the old spelling made a
	 * canonical runtime read as absent, and absent *passes* the docker check —
	 * so a containerd record would have rendered the empty docker chart stack
	 * the check above exists to prevent. Both spellings, both directions.
	 */
	it("honours the renamed container.runtime.name in both directions", () => {
		expect
			.soft(
				Arr.map(
					getActiveInfraCorrelations({
						"container.name": "app",
						"container.runtime.name": "containerd",
						"host.name": "node-1",
					}),
					(g) => g.kind,
				),
			)
			.toEqual(["host"])

		expect
			.soft(
				Arr.map(
					getActiveInfraCorrelations({
						"container.name": "app",
						"container.runtime.name": "docker",
					}),
					(g) => g.kind,
				),
			)
			.toEqual(["container"])

		{
			// prefers the canonical spelling when an instrumentation sends both
			// Dual-emitting SDKs exist; the canonical key is the one to believe.
			const groups = getActiveInfraCorrelations({
				"container.name": "app",
				"container.runtime.name": "containerd",
				"container.runtime": "docker",
				"host.name": "node-1",
			})
			expect.soft(Arr.map(groups, (g) => g.kind)).toEqual(["host"])
		}
		{
			// each group carries at least one chart
			const groups = getActiveInfraCorrelations({
				"k8s.pod.name": "p",
				"k8s.node.name": "n",
				"host.name": "h",
			})
			expect.soft(Arr.map(groups, (g) => g.kind)).toEqual(["pod", "node", "host"])
			for (const g of groups) {
				expect.soft(g.charts.length).toBeGreaterThan(0)
			}
		}
	})
})
