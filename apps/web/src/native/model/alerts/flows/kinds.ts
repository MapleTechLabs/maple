import {
	ALERT_FLOW_SHADOW_MODE,
	type AlertFlowMode,
	type AlertFlowNodeKind,
	isAlertFlowEntryKind,
} from "@maple/domain/alert-flows"
import { DateTime, Option } from "effect"
import type { PortNodeTone } from "@maple/views/service-map/xyflow/port-node"
import type { IconName } from "@maple/views/ui/icons.generated"
import { String as Str } from "effect"

/** The mode that records what it would send instead of sending (new flows start in it). */
export const SHADOW_MODE: AlertFlowMode = ALERT_FLOW_SHADOW_MODE

/** An ISO timestamp from the API in epoch ms, `NaN` when it does not parse. */
export const isoMs = (iso: string): number =>
	Option.match(DateTime.make(iso), { onNone: () => Number.NaN, onSome: DateTime.toEpochMillis })

// How each node kind reads on the canvas: the card's eyebrow, its palette name and its tone.

export interface KindMeta {
	/** The card's eyebrow, read as the start of a sentence ("Unless", "Wait"). */
	readonly label: string
	/** The palette's name for it. */
	readonly palette: string
	readonly tone: PortNodeTone
	/** One line in the inspector under the kind. */
	readonly hint: string
	/** The kind's mark on its card and in the step picker. */
	readonly icon: IconName
	/** Where the step picker lists it. */
	readonly group: StepGroupId
}

export type StepGroupId = "trigger" | "condition" | "context" | "action" | "end"

/** The step picker's sections, in the order a flow reads. */
export const STEP_GROUPS: ReadonlyArray<{ readonly id: StepGroupId; readonly label: string }> = [
	{ id: "trigger", label: "Start a path" },
	{ id: "condition", label: "Decide" },
	{ id: "context", label: "Add context" },
	{ id: "action", label: "Tell people" },
	{ id: "end", label: "Finish" },
]

export const KIND_META = {
	signal: {
		label: "When",
		palette: "Signal",
		tone: "primary",
		hint: "Starts a run when its rule breaches, after the rule's own checks.",
		icon: "PulseIcon",
		group: "trigger",
	},
	correlate: {
		label: "And",
		palette: "Correlate",
		tone: "info",
		hint: "Joins signals: all of them, any of them, or in order, within a window.",
		icon: "ConnectionIcon",
		group: "condition",
	},
	gate: {
		label: "Unless",
		palette: "Gate",
		tone: "neutral",
		hint: "Takes suppressed when any condition holds, pass otherwise.",
		icon: "FilterIcon",
		group: "condition",
	},
	wait: {
		label: "Wait",
		palette: "Wait",
		tone: "warning",
		hint: "Waits, then rechecks that the trigger still holds.",
		icon: "ClockIcon",
		group: "condition",
	},
	gather: {
		label: "Gather",
		palette: "Gather",
		tone: "chart-3",
		hint: "Read-only queries whose results the notifications and the investigation get.",
		icon: "FolderSearchIcon",
		group: "context",
	},
	investigate: {
		label: "Investigate",
		palette: "Investigate",
		tone: "chart-4",
		hint: "Runs one investigation and waits for its diagnosis, up to a timeout.",
		icon: "MagnifierCheckIcon",
		group: "context",
	},
	branch: {
		label: "Branch",
		palette: "Branch",
		tone: "info",
		hint: "Takes the first path whose conditions hold, otherwise the last.",
		icon: "BranchForkIcon",
		group: "condition",
	},
	notify: {
		label: "Notify",
		palette: "Notify",
		tone: "error",
		hint: "Sends to destinations and opens the run's incident.",
		icon: "PaperPlaneIcon",
		group: "action",
	},
	page: {
		label: "Page",
		palette: "Page",
		tone: "error",
		hint: "Starts an escalation chain on the run's incident.",
		icon: "BellIcon",
		group: "action",
	},
	status_page: {
		label: "Status page",
		palette: "Status page",
		tone: "error",
		hint: "Sets a component while the incident is open and resets it on resolve.",
		icon: "GlobeIcon",
		group: "action",
	},
	incident_event: {
		label: "Incident",
		palette: "Incident event",
		tone: "success",
		hint: "Starts a path when the run's incident goes unacknowledged, resolves or repeats.",
		icon: "FireIcon",
		group: "trigger",
	},
	end: {
		label: "End",
		palette: "End",
		tone: "neutral",
		hint: "A named stop, shown as the run's outcome.",
		icon: "SquareIcon",
		group: "end",
	},
} as const satisfies Record<AlertFlowNodeKind, KindMeta>

/** Entry kinds start paths, so they take no input. */
export const hasInput = (kind: AlertFlowNodeKind): boolean => !isAlertFlowEntryKind(kind)

/** `not_met` reads "not met". */
export const portLabel = (port: string): string => Str.replaceAll("_", " ")(port)
