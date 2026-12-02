// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Google Cloud's card for a member without `integrations:manage`: switches locked with the reason,
// no run or reconnect button, no Edit data or Disconnect in the menu, and messages sent anyway
// write nothing. The Foldkit card drew every control for everyone (intended: a real fix).
import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { MEMBER } from "../detail/piece-states"
import { GcpCardMessage as Msg } from "./gcp"
import { GCP_CHANGES_PENDING, GCP_HEALTHY, GCP_NOTHING_SEEN } from "./gcp-data"
import { given, run, story } from "./gcp-scene"

const role = HtmlLocator.role
const member = { grants: MEMBER }
const idOf = (status: typeof GCP_HEALTHY) => status.connectors[0]?.id ?? ""

describe("Google Cloud card grants", () => {
	it("a member sees every switch locked with the permission it needs, and no run button", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: GCP_CHANGES_PENDING } }, member)
					s.expect(role("switch", { name: "Log forwarding" })).toHaveAttribute(
						"aria-disabled",
						"true",
					)
					s.expect(role("switch", { name: "Security findings" })).toHaveAttribute(
						"aria-disabled",
						"true",
					)
					s.expect(
						role("group", { name: Policy.denialFor("integrations:manage").message }),
					).toExist()
					s.expect(role("button", { name: "Apply changes" })).toBeAbsent()
					const fresh = yield* given({ status: { ok: GCP_NOTHING_SEEN } }, member)
					fresh.expect(role("button", { name: "Reconnect" })).toBeAbsent()
					fresh.expect(Locator.text("Setup pending")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member's switches, menu picks and configure messages write nothing", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: { ok: GCP_HEALTHY } }, member)
					const id = idOf(GCP_HEALTHY)
					s.send(Msg.ToggledFeature({ id, capability: "metrics" }))
					s.send(Msg.PickedConnectionAction({ id, action: "configure" }))
					s.send(Msg.PickedConnectionAction({ id, action: "disconnect" }))
					s.send(Msg.ClickedConfigure({ id, stage: "apply" }))
					expect(s.model.configure).toBeNull()
					expect(s.model.disconnect).toBeNull()
					expect(s.pending).toHaveLength(0)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("integrations:manage alone unlocks the switches and the run button", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(
						{ status: { ok: GCP_CHANGES_PENDING } },
						{ grants: ["telemetry:read", "integrations:manage"] },
					)
					s.expect(role("switch", { name: "Log forwarding" })).toHaveAttribute(
						"aria-disabled",
						false,
					)
					s.expect(role("button", { name: "Apply changes" })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
