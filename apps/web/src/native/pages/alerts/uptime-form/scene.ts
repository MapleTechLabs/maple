// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The uptime form in an HtmlScene on fixture reads, for its scene tests. */
import { UptimeMonitorPublicId } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, Schema, type Scope } from "effect"
import { destinationRow, ORG } from "../../../../page/kit/alert-test-rows"
import type { MonitorAllowance } from "../../../../page/kit/billing/uptime-allowance"
import type { httpMonitor } from "../../../../page/kit/uptime/test-monitors"
import { ENTRY_MODEL } from "./def"
import { uptimeFormFixtureProps } from "./fixtures"
import { ZONES } from "./states"
import { UptimeFormPageNoDeps } from "./UptimeFormPage"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

export const ENGINEER = Policy.grantsOf(["org:engineer"])
export const MEMBER = Policy.grantsOf(["org:member"])
export const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
export const textbox = (name: string) => HtmlLocator.role("textbox", { name })
export const text = (value: string) => Locator.text(value)
export const publicId = Schema.encodeSync(UptimeMonitorPublicId)
export const URL_BOX = textbox("URL")

type Monitor = ReturnType<typeof httpMonitor>
export type Given = Readonly<{
	grants?: ReadonlyArray<Policy.Permission>
	search?: Readonly<{ monitorId?: string; serviceName?: string }>
	existing?: Monitor
	allowance?: MonitorAllowance | null
	destinations?: boolean
}>

/** The form on a session holding `grants`, with the org's services, zones and one destination synced. */
export const given = (options: Given = {}) =>
	Effect.gen(function* () {
		const grants = options.grants ?? ENGINEER
		const s = yield* HtmlScene.make(
			UptimeFormPageNoDeps,
			uptimeFormFixtureProps(ORG, options.search ?? {}, { grants }),
		)
		const loaded = { grants, services: ["checkout", "search"], timeZones: ZONES }
		const destinations = [destinationRow()]
		// Creating reads the balance; editing does not.
		if (options.existing === undefined) {
			const allowance = options.allowance ?? null
			s.given(
				ENTRY_MODEL,
				options.destinations === false
					? { ...loaded, allowance }
					: { ...loaded, allowance, destinations },
			)
		} else {
			const existing = options.existing
			s.given(
				ENTRY_MODEL,
				options.destinations === false
					? { ...loaded, existing }
					: { ...loaded, existing, destinations },
			)
		}
		if (options.destinations === false) s.keepPending("destinations")
		return s
	})

export const editing = (monitor: Monitor, options: Given = {}) =>
	given({ ...options, existing: monitor, search: { monitorId: publicId(monitor.id) } })

/** A new HTTP check on a URL: ready to save. */
export const withUrl = (url: string, options: Given = {}) =>
	Effect.gen(function* () {
		const s = yield* given(options)
		s.type(URL_BOX, url)
		return s
	})

export const allowance = (used: number, isBilledPastIncluded: boolean): MonitorAllowance => ({
	included: 10,
	used,
	isBilledPastIncluded,
})
