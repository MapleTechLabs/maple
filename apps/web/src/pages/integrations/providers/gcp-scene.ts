// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Google Cloud card's scene and story harness, shared by its behaviour and grants tests. */
import { HtmlScene } from "effect/ui/html/testing"
import { Story } from "effect/ui/testing"
import type * as Policy from "@maple/domain/policy"
import type { GcpResourcesResponse } from "@maple/domain/http"
import type { V2GcpIntegration, V2GcpSetupScripts } from "@maple/domain/http/v2"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { FleetRead } from "../../infra-integrations/model/gcp/data"
import type { LogVolume } from "../../infra-integrations/model/gcp/integration/gcp-schema"
import { gcpNothingSeen } from "../../infra-integrations/model/gcp/connector-state"
import { Number as Num, Array as Arr, Effect, Option } from "effect"
import { gcpProps, seededGcpCard } from "./gcp-fixtures"
import type { GcpAnswer, GcpCase } from "./gcp-states"
import { run } from "../../../testing/scene-helpers"

export type Viewer = Readonly<{ grants?: ReadonlyArray<Policy.Permission> }>

export const argsOf = (
	s: Readonly<{ pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }>,
) => Arr.map(s.pending, (pending) => pending.command.args)

export const namesOf = (
	s: Readonly<{ pending: ReadonlyArray<{ readonly command: { readonly name: string } }> }>,
) => Arr.map(s.pending, (pending) => pending.command.name)

type Name = "status" | "logVolume" | "fleet" | "inventory" | "disconnectScripts" | "configureScripts"

/** Any read's answer the card's queries take. */
type Value =
	| V2GcpIntegration
	| LogVolume
	| ReadonlyArray<FleetRead>
	| GcpResourcesResponse
	| V2GcpSetupScripts

interface Settles {
	loaded(name: Name, value: Value): void
	loadFailed(name: Name, error: LoadFailure): void
	keepPending(name: Name): void
}

/** Every read the case starts: answered as the case has it, else kept pending. */
const settle = (s: Settles, c: GcpCase) => {
	if (c.status === undefined || !("ok" in c.status)) return
	s.loaded("status", c.status.ok)
	const connectors = c.status.ok.connectors
	const answer = (name: Name, given: GcpAnswer<Value> | undefined) =>
		given === undefined
			? s.keepPending(name)
			: "ok" in given
				? s.loaded(name, given.ok)
				: s.loadFailed(name, given.failed)
	if (Arr.some(connectors, (entry) => entry.last_log_received_at !== null))
		answer("logVolume", c.band?.logVolume)
	if (Arr.some(connectors, (entry) => entry.last_metrics_received_at !== null)) {
		answer("fleet", c.band?.fleet)
		answer("inventory", c.band?.inventory)
	}
	const disconnect = Option.getOrUndefined(
		Option.map(
			Option.fromUndefinedOr(c.disconnect),
			(disconnect) => connectors[Num.decrement(disconnect.connector ?? 1)],
		),
	)
	if (disconnect !== undefined && !gcpNothingSeen(disconnect))
		answer("disconnectScripts", c.disconnect?.scripts)
	if (c.configure?.opened !== undefined) answer("configureScripts", c.configure.scripts)
}

/** The card's update on the case, with its reads settled. */
export const story = (c: GcpCase, viewer: Viewer = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(seededGcpCard(c), gcpProps(viewer))
		settle(s, c)
		return s
	})

/** The card drawn on the case, with its reads settled. */
export const given = (c: GcpCase, viewer: Viewer = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(seededGcpCard(c), gcpProps(viewer))
		settle(s, c)
		return s
	})

export { run }
