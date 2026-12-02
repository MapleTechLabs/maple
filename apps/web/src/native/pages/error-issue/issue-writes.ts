// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The rail's writes: which are in flight, their toasts, and what a severity pick asks first. */
import { allowedTransitionsForAll, type IssueSeverity, type WorkflowState } from "@maple/domain/http"
import { Array as Arr, Option } from "effect"
import { WORKFLOW_LABEL } from "../../../page/kit/issue-workflow"
import type { Busy, IssueModel, IssueWrite } from "./messages"

export const BUSY = {
	Transition: "state",
	Claim: "claim",
	Heartbeat: "heartbeat",
	Release: "release",
	SetSeverity: "severity",
	Unmerge: "unmerge",
} satisfies Readonly<Record<IssueWrite["_tag"], Busy>>

export const ERROR_TITLE = {
	Transition: "Couldn't change state",
	Claim: "Couldn't claim issue",
	Heartbeat: "Couldn't extend lease",
	Release: "Couldn't release issue",
	SetSeverity: "Couldn't change severity",
	Unmerge: "Couldn't unmerge issue",
} satisfies Readonly<Record<IssueWrite["_tag"], string>>

export const successTitle = (write: IssueWrite, severity: string | null): string => {
	switch (write._tag) {
		case "Transition":
			return `Moved to ${WORKFLOW_LABEL[write.toState]}`
		case "Claim":
			return "Claimed"
		case "Heartbeat":
			return "Lease extended"
		case "Release":
			return "Released"
		case "SetSeverity":
			return severity === null ? "Severity cleared" : `Severity set to ${severity}`
		case "Unmerge":
			return "Unmerged"
	}
}

/** A write of `write`'s kind may start: one of each kind at a time, a severity write always (latest pick wins). */
export const canStartWrite = (model: IssueModel, write: IssueWrite): boolean => {
	const kind = BUSY[write._tag]
	return kind === "severity" || !model.busy.includes(kind)
}

export const startedBusy = (model: IssueModel, write: IssueWrite): ReadonlyArray<Busy> => [
	...model.busy,
	BUSY[write._tag],
]

/** Drops one in-flight entry of the write's kind. */
export const settledBusy = (busy: ReadonlyArray<Busy>, write: IssueWrite): ReadonlyArray<Busy> => {
	const at = busy.indexOf(BUSY[write._tag])
	return at === -1 ? busy : [...busy.slice(0, at), ...busy.slice(at + 1)]
}

/** Only a reachable state other than the current one moves the issue. */
export const transitionOf = (current: WorkflowState, value: string): IssueWrite | null =>
	Option.match(
		Arr.findFirst(allowedTransitionsForAll([current]), (state) => state === value),
		{
			onNone: () => null,
			onSome: (toState) =>
				toState === current ? null : { _tag: "Transition", fromState: current, toState },
		},
	)

/** The names the escalation confirmation lists, by destination id; an unknown id reads as itself. */
export const destinationNamesOf = (
	destinations: ReadonlyArray<Readonly<{ id: string; name: string }>>,
	ids: ReadonlyArray<string>,
): ReadonlyArray<string> =>
	Arr.map(ids, (id) =>
		Option.getOrElse(
			Option.map(
				Arr.findFirst(destinations, (destination) => destination.id === id),
				(found) => found.name,
			),
			() => id,
		),
	)

export type PendingSeverity = Readonly<{ severity: IssueSeverity; destinationNames: ReadonlyArray<string> }>
