// What the session's permissions allow, and the denial a control without one shows.

import * as Policy from "@maple/domain/policy"

export type Grants = Readonly<{ grants: ReadonlyArray<Policy.Permission> }>

/** The viewer may change on-call schedules, overrides and escalation chains (`oncall:manage`). */
export const canManageOnCall = (model: Grants): boolean => Policy.can(model.grants, "oncall:manage")

/** The viewer may change SLOs and cost budgets (`slos:manage`). */
export const canManageSlos = (model: Grants): boolean => Policy.can(model.grants, "slos:manage")

/** The denial a disabled menu item or field shows for `permission`. */
export const denialReason = (permission: Policy.Permission): string => Policy.denialFor(permission).message

const denialTitle = (permission: Policy.Permission): string => `Needs ${Policy.permissions[permission].label}`

/** A locked control's tooltip: "Needs Manage alerts", then the denial on its own line. */
export const denialTooltip = (permission: Policy.Permission): string =>
	`${denialTitle(permission)}\n${denialReason(permission)}`
