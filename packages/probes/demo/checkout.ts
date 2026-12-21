import { setTimeout as sleep } from "node:timers/promises"

export async function charge(provider: string, orderId: string) {
	await sleep(5)
	if (provider === "offline") throw new Error("Provider unavailable")
	return `${provider}:${orderId}`
}
