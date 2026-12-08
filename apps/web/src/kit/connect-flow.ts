// The connect flow's shared data: status tones, rail items and check states.

import { type IconName } from "@maple/views/kit/icon.helpers"

export type StatusTone = "idle" | "working" | "ok" | "error"

export type RailItem = Readonly<{ icon: IconName; title: string; detail: string }>

/** A switch card's header note: where its switches live once the flow is done. */
export const CHANGE_LATER_NOTE = "Change later on the Connection tab"

/** The rail's last item on every source: where its settings live once the flow is done. */
export const connectionTabItem = (detail: string): RailItem => ({
	icon: "GearIcon",
	title: "Connection tab",
	detail: `On the source page: ${detail}`,
})

/** `working` spins; `active` is its still glyph, for a list re-read on a poll (a run's stages). */
export type CheckState = "done" | "working" | "active" | "pending" | "waiting" | "skipped" | "failed"
