export function total(cents: number, quantity: number) {
	return Math.round(cents * quantity * 1.07)
}

export function checkout(cents: number, quantity: number) {
	const receipt = JSON.stringify({ currency: "USD", quantity, total: total(cents, quantity) })
	return Buffer.byteLength(receipt)
}
