import type { Html, HtmlBuilder } from "foldkit/html"
import { badge, type BadgeOptions } from "@maple/views/ui/display"

// A record's state (a domain, key, connection, invoice) as a badge, one word and colour per state on every page.

/**
 * What a state means decides its look: `positive` is in effect (verified, active, connected),
 * `pending` is not yet (unverified, draft), `attention` wants a look soon (paused, expiring),
 * `broken` has stopped working (revoked, past due), `inert` is over on purpose (expired, void).
 */
export type StatusMeaning = "positive" | "pending" | "attention" | "broken" | "inert"

const VARIANT = {
	positive: "ok",
	pending: "muted",
	attention: "warn",
	broken: "crit",
	inert: "outline",
} as const satisfies Record<StatusMeaning, BadgeOptions["variant"]>

export const STATUS_PRESETS = {
	verified: { label: "Verified", meaning: "positive" },
	active: { label: "Active", meaning: "positive" },
	connected: { label: "Connected", meaning: "positive" },
	required: { label: "Required", meaning: "positive" },
	paid: { label: "Paid", meaning: "positive" },
	unverified: { label: "Unverified", meaning: "pending" },
	pending: { label: "Pending", meaning: "pending" },
	registering: { label: "Registering", meaning: "pending" },
	draft: { label: "Draft", meaning: "pending" },
	paused: { label: "Paused", meaning: "attention" },
	expiring: { label: "Expiring", meaning: "attention" },
	due: { label: "Due", meaning: "attention" },
	revoked: { label: "Revoked", meaning: "broken" },
	"past-due": { label: "Past due", meaning: "broken" },
	// A connection that stopped working (a failing discovery or webhook), as its health dot reads it.
	"needs-attention": { label: "Needs attention", meaning: "broken" },
	expired: { label: "Expired", meaning: "inert" },
	void: { label: "Void", meaning: "inert" },
	off: { label: "Off", meaning: "inert" },
} as const satisfies Record<string, Readonly<{ label: string; meaning: StatusMeaning }>>

export type StatusPreset = keyof typeof STATUS_PRESETS

export type StatusBadgeOptions = Readonly<{
	size?: BadgeOptions["size"]
	className?: string
	/** Replaces the preset's word with a more exact one in the same state ("Expires in 3d"). */
	label?: string
}>

/** A state's badge: the preset's word on the variant its meaning picks. */
export const statusBadge = <M>(
	h: HtmlBuilder<M>,
	status: StatusPreset,
	options: StatusBadgeOptions = {},
): Html => {
	const preset = STATUS_PRESETS[status]
	return badge(h, { variant: VARIANT[preset.meaning], size: options.size, className: options.className }, [
		options.label ?? preset.label,
	])
}

/** A label outside the presets (an unknown upstream state) on the variant its meaning picks. */
export const meaningBadge = <M>(
	h: HtmlBuilder<M>,
	meaning: StatusMeaning,
	label: string,
	options: Omit<StatusBadgeOptions, "label"> = {},
): Html => badge(h, { variant: VARIANT[meaning], size: options.size, className: options.className }, [label])
