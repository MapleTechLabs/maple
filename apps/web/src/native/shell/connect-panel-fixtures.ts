import type { Keys, ServiceRow } from "../../shell/connect-panel"

/** What the Connect panel draws from: its key read, the last hour's services and the reveal toggles. */
export type ConnectBody = Readonly<{
	keys: Keys
	services: ReadonlyArray<typeof ServiceRow.Type>
	isOverviewFailed: boolean
	isPublicKeyVisible: boolean
	isPrivateKeyVisible: boolean
}>

const ADMIN_KEYS: Keys = {
	_tag: "Ready",
	publicKey: "maple_pk_0123456789abcdef",
	privateKey: "maple_sk_fedcba9876543210",
}

const base: ConnectBody = {
	keys: { _tag: "Loading" },
	services: [],
	isOverviewFailed: false,
	isPublicKeyVisible: false,
	isPrivateKeyVisible: false,
}

/** Each state the panel's reads can be in; `null` is the closed popover (the trigger alone). */
export const CONNECT_STATES: ReadonlyArray<Readonly<{ name: string; body: ConnectBody | null }>> = [
	{ name: "closed", body: null },
	{ name: "loading", body: base },
	{ name: "waiting", body: { ...base, keys: ADMIN_KEYS } },
	{
		name: "connected",
		body: {
			...base,
			keys: ADMIN_KEYS,
			services: [
				{ serviceName: "checkout", spanCount: 120 },
				{ serviceName: "api", spanCount: 40 },
				{ serviceName: "demo-frontend", spanCount: 9 },
			],
		},
	},
	{
		name: "demo-only",
		body: { ...base, keys: ADMIN_KEYS, services: [{ serviceName: "demo-api", spanCount: 3 }] },
	},
	{ name: "status-unknown", body: { ...base, keys: ADMIN_KEYS, isOverviewFailed: true } },
	{
		name: "member",
		body: { ...base, keys: { _tag: "Ready", publicKey: "maple_pk_0123456789abcdef", privateKey: null } },
	},
	{ name: "keys-failed", body: { ...base, keys: { _tag: "Failed" } } },
	{
		name: "revealed",
		body: { ...base, keys: ADMIN_KEYS, isPublicKeyVisible: true, isPrivateKeyVisible: true },
	},
]
