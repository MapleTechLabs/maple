import type { V2Investigation } from "@maple/domain/http/v2"
import { Array as Arr, Option } from "effect"
import { VERDICT_LAB_CASES } from "../../../lab/verdict-fixture"
import type { InvestigationAnswers } from "./fixtures"

export const caseOf = (key: string): V2Investigation =>
	Option.getOrThrow(Arr.findFirst(VERDICT_LAB_CASES, (entry) => entry.key === key)).investigation

const ready = (investigation: V2Investigation, extra: InvestigationAnswers = {}): InvestigationAnswers => ({
	sync: { _tag: "Ready", investigation },
	...extra,
})

/** Each lab state's name and the answers that draw it. */
export const investigationStates = (): ReadonlyArray<readonly [string, InvestigationAnswers]> => {
	const diagnosed = caseOf("diagnosed")
	return [
		["loading", { id: diagnosed.id }],
		["missing", { id: diagnosed.id, sync: { _tag: "Missing" } }],
		["failed", { id: diagnosed.id, sync: { _tag: "Failed" } }],
		...Arr.map(VERDICT_LAB_CASES, (entry) => [`case-${entry.key}`, ready(entry.investigation)] as const),
		["evidence", ready(diagnosed, { search: { tab: "evidence" } })],
		["chat", ready(diagnosed, { search: { tab: "chat" } })],
		["transcript", ready(diagnosed, { search: { tab: "transcript" } })],

		["action-open", ready(diagnosed, { search: { action: 0 } })],
		["card-gate", ready(diagnosed, { aiCardGate: "trial" })],
		["resolving", ready(diagnosed, { busy: "resolve" })],
		["restarting", ready(caseOf("failed"), { busy: "restart" })],
	]
}
