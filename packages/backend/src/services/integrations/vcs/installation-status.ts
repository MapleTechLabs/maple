import type { VcsInstallStatus } from "@maple/domain/http"

/** A signal that moves an installation's status; `gone` is the provider's authoritative not-found. */
export type InstallationStatusEvent = "created" | "updated" | "unsuspend" | "suspend" | "deleted" | "gone"

export type InstallationStatusDecision =
	| { readonly _tag: "Apply"; readonly status: VcsInstallStatus }
	| { readonly _tag: "Ignore"; readonly reason: "stale" }

const targetOf = (event: InstallationStatusEvent): VcsInstallStatus => {
	switch (event) {
		case "suspend":
			return "suspended"
		case "deleted":
		case "gone":
			return "disconnected"
		case "created":
		case "updated":
		case "unsuspend":
			return "active"
	}
}

/**
 * Queue jobs can be retried or reordered: an event older than the last status change is ignored,
 * so a late `created` cannot revive a deleted installation. A newer event that keeps the status
 * still applies, to move the ordering mark forward.
 */
export const decideInstallationStatus = (input: {
	readonly event: InstallationStatusEvent
	readonly eventAt: number
	readonly statusChangedAt: number | null
}): InstallationStatusDecision =>
	input.statusChangedAt !== null && input.eventAt < input.statusChangedAt
		? { _tag: "Ignore", reason: "stale" }
		: { _tag: "Apply", status: targetOf(input.event) }

/** The row's status after an event: `applied` is false when the event was stale. */
export interface InstallationStatusTransition {
	readonly applied: boolean
	readonly status: VcsInstallStatus
	readonly suspendedAt: number | null
}
