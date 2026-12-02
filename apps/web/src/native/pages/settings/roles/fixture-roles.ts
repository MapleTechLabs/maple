/** The Roles tab's fixture list: the built-in roles and three custom ones, and who holds On-call. */
import {
	CHECKOUT_TEAM,
	ON_CALL,
	roleList,
	roleMembers,
	STATUS_EDITOR,
} from "../../../../page/settings/roles/test-roles"

export const fixtureRoleList = () => roleList([CHECKOUT_TEAM, ON_CALL, STATUS_EDITOR])

export const fixtureRoleHolders = () =>
	roleMembers([
		{ id: "user_grace", name: "Grace Hopper" },
		{ id: "user_alan", name: "Alan Turing" },
		{ id: "user_katherine", name: "Katherine Johnson" },
	])

export { CHECKOUT_TEAM, ON_CALL, STATUS_EDITOR }
