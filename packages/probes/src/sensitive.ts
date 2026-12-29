// The lists in protocol/sensitive-names.json, which every SDK and the API share. A name cannot prove
// that a value is safe to export: this catches accidents, and the application still chooses.
export const contains = [
	"password",
	"passwd",
	"passphrase",
	"passcode",
	"pwd",
	"token",
	"secret",
	"credential",
	"apikey",
	"accesskey",
	"privatekey",
	"privkey",
	"ingestkey",
	"signingkey",
	"encryptionkey",
	"masterkey",
	"licensekey",
	"authorization",
	"cookie",
	"sessionid",
	"bearer",
	"jwt",
	"signature",
	"connectionstring",
	"securitycode",
	"email",
	"phone",
	"firstname",
	"lastname",
	"fullname",
	"address",
	"dateofbirth",
	"socialsecurity",
	"creditcard",
	"cardnumber",
	"cvv",
	"iban",
]
// Too short to match inside a longer name: "pin" would block "shipping".
export const words = [
	"auth",
	"hmac",
	"pem",
	"sid",
	"mnemonic",
	"passport",
	"otp",
	"totp",
	"mfa",
	"pin",
	"cvc",
	"dob",
	"dsn",
	"ssn",
]
/** Also refused at the start or end of a word, as in "userssn". */
export const wordAffixes = ["ssn"]

export function sensitiveParameter(name: string) {
	const compact = name.replace(/[_$]/g, "").toLowerCase()
	if (contains.some((part) => compact.includes(part))) return true
	// Split "customerDob", "OTPCode" and "customer_dob", so the end of "class" and the start of
	// "Number" cannot form "ssn". Two passes: in "userAPin" the two boundaries share a letter.
	const parts = name
		.replace(/([a-z])([A-Z])/g, "$1_$2")
		.replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
		.toLowerCase()
		.split(/[_$0-9]+/)
	return (
		words.includes(compact) ||
		parts.some(
			(part) =>
				words.includes(part) ||
				wordAffixes.some((affix) => part.startsWith(affix) || part.endsWith(affix)),
		)
	)
}
