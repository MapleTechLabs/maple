import type { GithubIntegrationStatus } from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import { Number as Num, Array as Arr } from "effect"
import { GITHUB_STATUS_READ } from "./github"
import {
	attentionOr,
	type CardStatus,
	CONNECT,
	fold,
	type IntegrationOverview,
	lastSyncOf,
	maxMs,
	NOT_CONNECTED,
	unavailableOverview,
	unavailableStatus,
} from "./overview"
import type { ProviderSummary } from "./provider"

export const GITHUB_SUMMARY: ProviderSummary<GithubIntegrationStatus> = {
	id: "github",
	statusRead: GITHUB_STATUS_READ,
	cardStatus: (slot) =>
		fold(
			slot,
			(status): CardStatus => {
				if (status.state === "disconnected") return { label: "Deactivated", variant: "warn" }
				if (status.state === "suspended") return { label: "Suspended", variant: "warn" }
				if (!status.connected) return NOT_CONNECTED
				const count = Arr.filter(status.repositories, (repo) => repo.status === "active").length
				return { label: count > 0 ? countLabel(count, "repo") : "Connected", variant: "ok" }
			},
			unavailableStatus,
		),
	overview: (slot) =>
		fold(
			slot,
			(status): IntegrationOverview => {
				const context =
					status.accountLogin !== null ? `@${status.accountLogin} · GitHub App` : "GitHub App"
				const halted = (stateLabel: string, issue: string): IntegrationOverview => ({
					kind: "connected",
					health: "attention",
					stateLabel,
					context,
					stat: null,
					lastSync: null,
					issue,
				})
				if (status.state === "disconnected") return halted("Deactivated", "Reinstall the app")
				if (status.state === "suspended") return halted("Suspended", "Suspended on GitHub")
				if (!status.connected) return CONNECT
				const active = Arr.filter(status.repositories, (repo) => repo.status === "active")
				const removed = Num.subtract(status.repositories.length, active.length)
				const failing = Arr.filter(active, (repo) => repo.lastSyncError != null).length
				const issue =
					failing > 0
						? `${countLabel(failing, "repo")} failing`
						: removed > 0
							? `${countLabel(removed, "repo")} removed`
							: null
				return {
					kind: "connected",
					...attentionOr(issue),
					context,
					stat: active.length > 0 ? `${countLabel(active.length, "repo")} synced` : null,
					lastSync: lastSyncOf(maxMs(Arr.map(active, (repo) => repo.lastSyncedAt))),
					issue,
				}
			},
			unavailableOverview,
		),
}
