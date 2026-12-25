/** The rail's writes: which are in flight, their toasts, and what a severity pick asks first. */
import { allowedTransitionsForAll, type WorkflowState } from "@maple/domain/http"
import { Number as Num, Array as Arr, Option } from "effect"
import { countLabel } from "@maple/ui/lib/format"
import { WORKFLOW_LABEL } from "../../kit/issue-workflow"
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
			return write.snoozeDays === undefined
				? `Moved to ${WORKFLOW_LABEL[write.toState]}`
				: `Snoozed for ${countLabel(write.snoozeDays, "day")}`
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
	return at === -1 ? busy : [...busy.slice(0, at), ...busy.slice(Num.increment(at))]
}

/** The snoozes the status menu offers, by its item's value. */
export const SNOOZES: ReadonlyArray<Readonly<{ value: string; days: number }>> = [
	{ value: "snooze:1", days: 1 },
	{ value: "snooze:7", days: 7 },
	{ value: "snooze:30", days: 30 },
]

/** A snooze is a "Won't fix" with an end, so an issue already there takes a new end in place. */
export const canSnooze = (current: WorkflowState): boolean =>
	current === "wontfix" || Arr.contains(allowedTransitionsForAll([current]), "wontfix")

const snoozeOf = (current: WorkflowState, value: string): Option.Option<IssueWrite> =>
	canSnooze(current)
		? Option.map(
				Arr.findFirst(SNOOZES, (snooze) => snooze.value === value),
				({ days }) => ({
					_tag: "Transition",
					fromState: current,
					toState: "wontfix",
					snoozeDays: days,
				}),
			)
		: Option.none()

/** Only a reachable state other than the current one, or a snooze, moves the issue. */
export const transitionOf = (current: WorkflowState, value: string): IssueWrite | null =>
	Option.match(
		Arr.findFirst(allowedTransitionsForAll([current]), (state) => state === value),
		{
			onNone: () => Option.getOrNull(snoozeOf(current, value)),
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
