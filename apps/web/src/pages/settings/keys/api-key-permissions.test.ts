import { UserId } from "@maple/primitives"
import { Schema } from "effect"
import { expect, it } from "vitest"
import { apiKeyRowPermissions } from "./api-key-permissions"

const ME = Schema.decodeSync(UserId)("user_me")
const OTHER = Schema.decodeSync(UserId)("user_other")
const live = { revoked: false, created_by: ME }

it("apiKeyRowPermissions", () => {
	// lets an admin roll and revoke any live key
	expect
		.soft(
			apiKeyRowPermissions(
				{ ...live, kind: "standard", created_by: OTHER },
				{ canManageKeys: true, userId: ME },
			),
		)
		.toEqual({ canRoll: true, canRevoke: true })

	// lets a member revoke only their own MCP key, and never roll
	const member = { canManageKeys: false, userId: ME }
	expect.soft(apiKeyRowPermissions({ ...live, kind: "mcp" }, member)).toEqual({
		canRoll: false,
		canRevoke: true,
	})
	expect.soft(apiKeyRowPermissions({ ...live, kind: "mcp", created_by: OTHER }, member)).toEqual({
		canRoll: false,
		canRevoke: false,
	})
	expect.soft(apiKeyRowPermissions({ ...live, kind: "standard" }, member)).toEqual({
		canRoll: false,
		canRevoke: false,
	})

	// lets an engineer roll and revoke the standard keys they created, and no others
	const engineer = { canManageKeys: false, canCreateRestricted: true, userId: ME }
	expect.soft(apiKeyRowPermissions({ ...live, kind: "standard" }, engineer)).toEqual({
		canRoll: true,
		canRevoke: true,
	})
	expect.soft(apiKeyRowPermissions({ ...live, kind: "standard", created_by: OTHER }, engineer)).toEqual({
		canRoll: false,
		canRevoke: false,
	})

	// lets a member revoke their own phone's device key; an admin revokes any but rolls none
	expect
		.soft(apiKeyRowPermissions({ ...live, kind: "device" }, { canManageKeys: false, userId: ME }))
		.toEqual({
			canRoll: false,
			canRevoke: true,
		})
	expect
		.soft(
			apiKeyRowPermissions(
				{ ...live, kind: "device", created_by: OTHER },
				{ canManageKeys: false, userId: ME },
			),
		)
		.toEqual({ canRoll: false, canRevoke: false })
	expect
		.soft(
			apiKeyRowPermissions(
				{ ...live, kind: "device", created_by: OTHER },
				{ canManageKeys: true, userId: ME },
			),
		)
		.toEqual({ canRoll: false, canRevoke: true })

	// offers nothing on a revoked key or before the session names the viewer
	expect
		.soft(
			apiKeyRowPermissions(
				{ ...live, kind: "mcp", revoked: true },
				{ canManageKeys: true, userId: ME },
			),
		)
		.toEqual({
			canRoll: false,
			canRevoke: false,
		})
	expect
		.soft(
			apiKeyRowPermissions({ ...live, kind: "mcp" }, { canManageKeys: false, userId: null }).canRevoke,
		)
		.toBe(false)
})
