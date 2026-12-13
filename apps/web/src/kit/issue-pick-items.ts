// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import {
	allowedTransitionsForAll,
	MACHINE_OWNED_WORKFLOW_STATES,
	WORKFLOW_STATE_ORDER,
	type WorkflowState,
} from "@maple/domain/http"
import { Number as Num, Array as Arr } from "effect"
import { SEVERITY_LABEL, SEVERITY_ORDER } from "./issue-severity"
import { WORKFLOW_LABEL } from "./issue-workflow"
import type { QuickPickItem } from "./QuickPick"

// The severity and status pickers' rows, as `page/errors/kit/pickers` lists them.

/** Hotkeys shown in the pickers and handled by the hub on the focused row. */
export const PICKER_HOTKEY = { severity: "P", state: "S" } as const

export const severityPickItems: ReadonlyArray<QuickPickItem> = [
	{
		value: "none",
		label: "No severity",
		icon: { _tag: "Severity", severity: null },
		shortcut: "0",
		keywords: "none unset clear",
	},
	...Arr.map(SEVERITY_ORDER, (severity, index): QuickPickItem => ({
		value: severity,
		label: SEVERITY_LABEL[severity],
		icon: { _tag: "Severity", severity },
		shortcut: String(Num.increment(index)),
	})),
]

/** `regressed` and `verifying` are set by the ticks, never chosen. */
const OFFERED_STATES = Arr.filter(WORKFLOW_STATE_ORDER, (state) => !MACHINE_OWNED_WORKFLOW_STATES.has(state))

/** Unreachable states stay listed but dimmed: the digits mean the same on every row. */
export const statePickItems = (current: WorkflowState): ReadonlyArray<QuickPickItem> => {
	const allowed = new Set<WorkflowState>(allowedTransitionsForAll([current]))
	return Arr.map(OFFERED_STATES, (state, index) => ({
		value: state,
		label: WORKFLOW_LABEL[state],
		icon: { _tag: "Workflow", state, size: 14 },
		shortcut: String(Num.increment(index)),
		isDisabled: state !== current && !allowed.has(state),
	}))
}
