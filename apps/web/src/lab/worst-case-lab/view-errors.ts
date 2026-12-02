import { sampleTraces } from "../worst-case-docs"
import { signalRowLab } from "./signal-row-lab"
import type { Html } from "foldkit/html"
import { identityAvatar } from "../../page/kit/issue-actor"
import { occurrencesTable } from "../../page/errors/kit/occurrences-table"
import { actorIdentities } from "./fixture"
import type { Model } from "./model"
import { type H, narrow, wcSection } from "./view-parts"
import { Array as Arr } from "effect"

// Occurrences, a signal row, avatars.

export const errorsSection = (h: H, model: Model): Html => {
	return wcSection(h, "wc-errors", "Errors: occurrences, signal row, avatars", [
		h.div(
			[h.Class("max-w-4xl rounded-md border")],
			[occurrencesTable(h, sampleTraces(model.mode), { nowMs: model.nowMs, timeZone: model.timeZone })],
		),
		h.div(
			[h.Class("@container/page max-w-5xl rounded-md border")],
			[signalRowLab(model.mode, model.nowMs, model.timeZone)(h)],
		),
		narrow(h, [
			h.div(
				[h.Class("space-y-2")],
				Arr.map(actorIdentities(model.mode), (identity) =>
					h.div(
						[h.Key(identity.seed), h.Class("flex items-center gap-2 text-xs")],
						[
							identityAvatar(h, identity),
							identityAvatar(h, identity, "md"),
							h.span([h.Class("truncate")], [identity.name]),
						],
					),
				),
			),
		]),
	])
}
