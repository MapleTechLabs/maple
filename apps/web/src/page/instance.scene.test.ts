import { OrgId } from "@maple/domain"
import { Schema } from "effect"
import { describe, expect, test } from "vitest"
import { AppRoute } from "../route"
import type { PageContext } from "./contract"
import { Message } from "./infra-integrations/gcp/workload/model"
import { enterRoute, type PageMessage, type PageSlot, updatePage } from "./registry"

// The registry's instance stamps, on a Foldkit page keyed by its route (one instance per GCP
// workload). Pages that held these tests before are islands now: each instance is its own root.

const orgId = Schema.decodeSync(OrgId)("org_acme")
const otherOrgId = Schema.decodeSync(OrgId)("org_other")
const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

const routeOf = (name: string) => AppRoute.InfraGcpResource({ service: "run", name, search: {} })
const keyOf = (name: string) => `InfraGcpResource:run:${name}`

const stamp = (
	name: string,
	instance: number,
	message: Message,
	org: string = orgId,
): PageMessage => ({
	_tag: "InfraGcpResource",
	key: keyOf(name),
	orgId: org,
	instance,
	message,
})

const send = (slot: PageSlot | null, message: PageMessage) => updatePage(slot, message, context)

const opened = (current: PageSlot | null, name: string, instance: number): PageSlot | null =>
	enterRoute(current, routeOf(name), context, instance).slot

const tick = Message.ClickedReload()

describe("page instances", () => {
	test("a Message stamped for another org's instance of the same page is dropped", () => {
		const onA = opened(null, "fp_a", 1)
		expect(send(onA, stamp("fp_a", 1, tick, otherOrgId)).slot).toBe(onA)
		expect(send(onA, stamp("fp_a", 1, tick)).slot).not.toBe(onA)
	})

	test("A -> B -> A: a late answer from the first visit is dropped by the second", () => {
		const backOnA = opened(opened(opened(null, "fp_a", 1), "fp_b", 2), "fp_a", 3)
		expect(send(backOnA, stamp("fp_a", 1, tick)).slot).toBe(backOnA)
		expect(send(backOnA, stamp("fp_a", 3, tick)).slot).not.toBe(backOnA)
	})

	test("B's page ignores a late Message for A", () => {
		const onB = opened(opened(null, "fp_a", 1), "fp_b", 2)
		expect(onB?.key).toBe(keyOf("fp_b"))
		expect(send(onB, stamp("fp_a", 1, tick)).slot).toBe(onB)
	})
})
