import * as Policy from "@maple/domain/policy"
import { Array as Arr } from "effect"
import type { MenuEntry } from "@maple/views/ui/menu-view"
import { denialReason } from "./session-grants"

// Controls behind a permission, drawn disabled with who can use them for a viewer without it: menu
// items, switches, link buttons, and any control when the view only has the verdict.

type Grants = Readonly<{ grants: ReadonlyArray<Policy.Permission> }>

const hasGrant = (model: Grants, permission: Policy.Permission): boolean =>
	Policy.can(model.grants, permission)

/**
 * A row menu's entries for a viewer without `permission`: every item disabled, the denial as its
 * tooltip, except the `readOnly` values (Open, View), which need no permission.
 */
export const gatedEntries = (
	model: Grants,
	permission: Policy.Permission,
	entries: ReadonlyArray<MenuEntry>,
	readOnly: ReadonlyArray<string> = [],
): ReadonlyArray<MenuEntry> => {
	if (hasGrant(model, permission)) return entries
	const reason = denialReason(permission)
	return Arr.map(entries, (entry): MenuEntry =>
		entry._tag === "Item" && !readOnly.includes(entry.value)
			? { ...entry, isDisabled: true, tooltip: { content: [reason] } }
			: entry,
	)
}
