/** The escalation chain editor's states, as answers and edits both page versions are drawn from. */
import { OnCallScheduleId } from "@maple/domain/http"
import { EscalationChainPublicId, type V2EscalationChain, type V2OnCallSchedule } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { AlertDestinationRow, AlertRuleRow } from "@maple/web-data/collections/alerts"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import {
	chainDestinations,
	chainOf,
	chainScheduleUuid,
	populatedChains,
} from "../model/shared/escalation-test-fixtures"
import { CHAIN_NOT_FOUND_CODE } from "../model/shared/escalation-chains"
import {
	memberId,
	membersWithAnalysts,
	oncallMembers,
	populatedSchedules,
} from "../model/shared/oncall-test-fixtures"
import type { OrgMember } from "../model/shared/org-members"
import { ruleId, ruleRow } from "../../../kit/alert-test-rows"

export type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }> | undefined

/** One thing the viewer did, in order, after every read answered. */
export type ChainEdit =
	| Readonly<{ _tag: "Name"; value: string }>
	| Readonly<{ _tag: "Wait"; key: string; value: string }>
	| Readonly<{ _tag: "Insert"; index: number }>
	| Readonly<{ _tag: "Pick"; key: string; value: string }>
	| Readonly<{ _tag: "Save" }>
	| Readonly<{ _tag: "SaveFailed"; failure: LoadFailure }>
	| Readonly<{ _tag: "Delete" }>
	| Readonly<{ _tag: "ConfirmDelete" }>
	| Readonly<{ _tag: "DeleteFailed"; failure: LoadFailure }>
	| Readonly<{ _tag: "Cancel" }>

export type ChainAnswers = Readonly<{
	/** The URL's chain id; absent is the new chain. */
	chainId?: string | undefined
	/** `undefined` until the session answers. */
	grants?: ReadonlyArray<Policy.Permission> | undefined
	existing?: Answer<V2EscalationChain> | undefined
	/** `undefined` while loading; a failure reads as the directory's words. */
	members?: Readonly<{ ok: ReadonlyArray<OrgMember> }> | Readonly<{ failed: string }> | undefined
	schedules?: Answer<ReadonlyArray<V2OnCallSchedule>> | undefined
	/** `undefined` while the live rows have not arrived. */
	destinations?: ReadonlyArray<AlertDestinationRow> | undefined
	rules?: ReadonlyArray<AlertRuleRow> | undefined
	edits?: ReadonlyArray<ChainEdit> | undefined
}>

export const ENGINEER = Policy.grantsOf(["org:engineer"])
export const MEMBER = Policy.grantsOf(["org:member"])
export const failure = toLoadFailure(new Error("The API is down"))
export const goneFailure: LoadFailure = { ...failure, code: CHAIN_NOT_FOUND_CODE, message: "Not found" }

export const CHAIN_RULES = [
	ruleRow(1, { name: "Checkout error rate" }),
	ruleRow(2, { name: "Checkout p95 latency", enabled: false }),
	ruleRow(3, { name: "Payments webhook failures" }),
]

/** The fixture destinations with the type their name says, so each draws its own mark. */
const TYPES: ReadonlyArray<readonly [prefix: string, type: string, chatConnector?: string]> = [
	["Slack", "chat", "slack"],
	["PagerDuty", "pagerduty"],
	["Email", "email"],
	["Discord", "discord"],
	["Microsoft Teams", "microsoft-teams"],
]
export const CHAIN_DESTINATIONS: ReadonlyArray<AlertDestinationRow> = Arr.map(chainDestinations, (row) =>
	Option.match(
		Arr.findFirst(TYPES, ([prefix]) => Str.startsWith(prefix)(row.name)),
		{
			onNone: () => row,
			onSome: ([, type, chatConnector]) => ({
				...row,
				type,
				config_json: {
					summary: row.name,
					channelLabel: null,
					...Option.match(Option.fromUndefinedOr(chatConnector), {
						onNone: () => undefined,
						onSome: (chatConnector) => ({ chatConnector }),
					}),
				},
			}),
		},
	),
)

/** One schedule, under the id the fixture chains page. */
export const CHAIN_SCHEDULES: ReadonlyArray<V2OnCallSchedule> = Arr.map(
	Arr.take(populatedSchedules(), 1),
	(schedule) => ({ ...schedule, id: Schema.decodeSync(OnCallScheduleId)(chainScheduleUuid(1)) }),
)

/** The everyday chain, paging a schedule and a person beside its destinations. */
export const EVERYDAY = chainOf({
	n: 1,
	name: "Checkout on-call",
	description: "Checkout team first, then the platform lead.",
	steps: [
		{ destinations: [1], schedules: [1], wait: 10 },
		{ destinations: [2], wait: 15 },
		{ destinations: [3], users: [memberId(0)], wait: 30 },
	],
	repeat: 2,
	ruleIds: [ruleId(1), ruleId(2)],
})

/** No rule starts it: its delete can go through. */
export const UNUSED = chainOf({
	n: 4,
	name: "Weekend backup",
	steps: [{ destinations: [4], wait: 20 }],
})

/** Ten steps, the most a chain holds. */
export const LONG = populatedChains([])[2] ?? EVERYDAY

/** The everyday chain with someone on its first step whose role cannot respond to incidents. */
export const UNANSWERED = chainOf({
	n: 1,
	name: "Checkout on-call",
	description: "Checkout team first, then the platform lead.",
	steps: [
		{ destinations: [1], users: [memberId(5)], wait: 10 },
		{ destinations: [2], wait: 15 },
		{ destinations: [3], users: [memberId(0)], wait: 30 },
	],
	repeat: 2,
	ruleIds: [ruleId(1), ruleId(2)],
})

/** The public id the route carries for `chain`. */
export const routeIdOf = (chain: V2EscalationChain): string =>
	Schema.encodeSync(EscalationChainPublicId)(chain.id)

/** Every list answered, on an engineer's session. */
const lists: ChainAnswers = {
	grants: ENGINEER,
	members: { ok: oncallMembers },
	schedules: { ok: CHAIN_SCHEDULES },
	destinations: CHAIN_DESTINATIONS,
	rules: CHAIN_RULES,
}
const editing = (chain: V2EscalationChain, fields: ChainAnswers = {}): ChainAnswers => ({
	...lists,
	chainId: routeIdOf(chain),
	existing: { ok: chain },
	...fields,
})

export const CHAIN_STATES: ReadonlyArray<readonly [string, ChainAnswers]> = [
	["entry", {}],
	["new", lists],
	["new-lists-loading", { grants: ENGINEER }],
	[
		"new-picked",
		{
			...lists,
			edits: [
				{ _tag: "Name", value: "Checkout on-call" },
				{ _tag: "Pick", key: "s0", value: `destination:${CHAIN_DESTINATIONS[0]?.id ?? ""}` },
				{ _tag: "Pick", key: "s0", value: `user:${memberId(1)}` },
			],
		},
	],
	["new-errors", { ...lists, edits: [{ _tag: "Save" }] }],
	["invalid", { ...lists, edits: [{ _tag: "Wait", key: "s0", value: "2000" }, { _tag: "Save" }] }],
	["new-member", { ...lists, grants: MEMBER }],
	["bad-id", { ...lists, chainId: "not-a-chain" }],
	["edit-loading", { ...lists, chainId: routeIdOf(EVERYDAY) }],
	["edit-failed", { ...lists, chainId: routeIdOf(EVERYDAY), existing: { failed: failure } }],
	["edit-gone", { ...lists, chainId: routeIdOf(EVERYDAY), existing: { failed: goneFailure } }],
	["populated", editing(EVERYDAY)],
	[
		"populated-lists-loading",
		{ grants: ENGINEER, chainId: routeIdOf(EVERYDAY), existing: { ok: EVERYDAY } },
	],
	[
		"members-failed",
		editing(EVERYDAY, { members: { failed: "Clerk is down" }, schedules: { failed: failure } }),
	],
	["inserted", editing(EVERYDAY, { edits: [{ _tag: "Insert", index: 1 }] })],
	["saving", editing(EVERYDAY, { edits: [{ _tag: "Save" }] })],
	["save-failed", editing(EVERYDAY, { edits: [{ _tag: "Save" }, { _tag: "SaveFailed", failure }] })],
	[
		"save-gone",
		editing(EVERYDAY, { edits: [{ _tag: "Save" }, { _tag: "SaveFailed", failure: goneFailure }] }),
	],
	["delete", editing(EVERYDAY, { edits: [{ _tag: "Delete" }] })],
	["delete-unused", editing(UNUSED, { edits: [{ _tag: "Delete" }] })],
	["deleting", editing(UNUSED, { edits: [{ _tag: "Delete" }, { _tag: "ConfirmDelete" }] })],
	[
		"delete-failed",
		editing(UNUSED, {
			edits: [{ _tag: "Delete" }, { _tag: "ConfirmDelete" }, { _tag: "DeleteFailed", failure }],
		}),
	],
	["leave", editing(EVERYDAY, { edits: [{ _tag: "Wait", key: "s0", value: "20" }, { _tag: "Cancel" }] })],
	["readonly", editing(EVERYDAY, { grants: MEMBER })],
	["long", editing(LONG)],
	["cannot-respond", editing(UNANSWERED, { members: { ok: membersWithAnalysts } })],
]
