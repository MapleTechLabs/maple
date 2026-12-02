/** The new page builder's states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import type * as Policy from "@maple/domain/policy"
import type { V2UptimeMonitor } from "@maple/domain/http/v2"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { downMonitor, heartbeatMonitor, httpMonitor, monitorId } from "../../../page/kit/uptime/test-monitors"
import { SLUG_TAKEN } from "../../../page/status-pages/shared/slug"
import { MEMBER } from "./list-states"

export const BUILDER_NOW = Date.UTC(2026, 9, 1, 12)

/** Three monitors and a heartbeat: the page starts with the three. */
export const BUILDER_MONITORS: ReadonlyArray<V2UptimeMonitor> = [
	httpMonitor(),
	downMonitor(),
	httpMonitor({
		id: monitorId(6),
		name: "postgres",
		kind: "tcp",
		config: { type: "tcp", host: "db.acme.dev", port: 5432, timeout_ms: 10000 },
	}),
	heartbeatMonitor(),
]

/** Past eight monitors the page starts empty. */
export const MANY_MONITORS: ReadonlyArray<V2UptimeMonitor> = Array.from({ length: 9 }, (_, index) =>
	httpMonitor({ id: monitorId(index), name: `m${index}` }),
)

export type BuilderCase = Readonly<{
	setup?: "agent" | "manual" | null
	grants?: ReadonlyArray<Policy.Permission>
	/** The monitors read's answer; absent while it loads. */
	monitors?: { readonly ok: ReadonlyArray<V2UptimeMonitor> } | { readonly failed: LoadFailure }
	name?: string
	slug?: string
	customDomain?: string
	/** The first row opened in place. */
	openFirstRow?: boolean
	/** The Add components sheet open. */
	addSheet?: boolean
	/** A create in flight. */
	submitting?: "publish" | "draft"
	/** The create answered that the address is taken. */
	slugTaken?: boolean
}>

const FAILURE = toLoadFailure(new Error("down"))
export const SLUG_TAKEN_FAILURE: LoadFailure = { ...toLoadFailure(new Error("taken")), code: SLUG_TAKEN }

const READY = { setup: "manual", monitors: { ok: BUILDER_MONITORS } } as const

export const BUILDER_STATES: ReadonlyArray<readonly [string, BuilderCase]> = [
	["choose", { setup: null, monitors: { ok: BUILDER_MONITORS } }],
	["choose-member", { setup: null, grants: MEMBER, monitors: { ok: BUILDER_MONITORS } }],
	["agent", { setup: "agent", monitors: { ok: BUILDER_MONITORS } }],
	["loading", { setup: "manual" }],
	["failed", { setup: "manual", monitors: { failed: FAILURE } }],
	["seeded", READY],
	["many", { setup: "manual", monitors: { ok: MANY_MONITORS } }],
	["no-monitors", { setup: "manual", monitors: { ok: [] } }],
	["member", { ...READY, grants: MEMBER }],
	["named", { ...READY, name: "Acme Status" }],
	["bad-slug", { ...READY, name: "Acme Status", slug: "A!" }],
	["bad-domain", { ...READY, name: "Acme Status", customDomain: "not a domain" }],
	["row-open", { ...READY, name: "Acme Status", openFirstRow: true }],
	["add-sheet", { ...READY, addSheet: true }],
	["publishing", { ...READY, name: "Acme Status", submitting: "publish" }],
	["slug-taken", { ...READY, name: "Acme Status", slugTaken: true }],
]
