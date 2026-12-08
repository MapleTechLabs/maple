import type { ActorDocument } from "@maple/domain/http"
import { internalAgentLabel } from "@maple/domain/system-agents"
import { initialsFrom } from "@maple/ui/lib/initials"
import { shortId as truncateId } from "@maple/ui/lib/ids"
import { String as Str } from "effect"

// Actor avatars and chips.
// TODO(actor-directory): people should resolve through the Clerk member directory; here every
// person renders as their short id, the fallback for an unknown member.

export interface ActorIdentity {
	readonly kind: "user" | "agent"
	readonly internal: boolean
	readonly name: string
	/** The model for an agent (or its raw name behind a friendly label); people have none here. */
	readonly detail: string | null
	readonly initials: string
	readonly seed: string
	/** A directory member's photo. */
	readonly imageUrl?: string | null
}

const shortId = (id: string): string => {
	const withoutPrefix = Str.includes("_")(id) ? (Str.split("_")(id).at(-1) ?? id) : id
	return truncateId(withoutPrefix, "generic", { length: 6 })
}

export const resolveActorIdentity = (actor: ActorDocument): ActorIdentity => {
	if (actor.type === "agent") {
		const label = actor.agentName ? internalAgentLabel(actor.agentName) : null
		const name = label ?? actor.agentName ?? "Agent"
		return {
			kind: "agent",
			internal: label !== null,
			name,
			detail: actor.model ?? (label ? actor.agentName : null),
			initials: initialsFrom(name),
			seed: actor.agentName ?? actor.id,
		}
	}
	const raw = actor.userId ?? actor.id
	return {
		kind: "user",
		internal: false,
		name: shortId(raw),
		detail: null,
		// No directory name yet: the raw id's leading characters ("00", "2A") are not initials.
		initials: "",
		seed: raw,
	}
}
