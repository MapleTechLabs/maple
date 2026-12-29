import { Array as Arr, pipe, String as Str } from "effect"

// The lists in packages/probes/protocol/sensitive-names.json, which every probes SDK applies too.
// Checked here as well, so an SDK that misses a name cannot be asked for it.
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
export const wordAffixes = ["ssn"]

/** Whether a probe parameter is named like a credential or personal data. */
export const isSensitiveProbeParameter = (name: string): boolean => {
	const compact = Str.toLowerCase(Str.replace(/[_$]/g, "")(name))
	// Two passes: in "userAPin" the two boundaries share a letter.
	const parts = pipe(
		name,
		Str.replace(/([a-z])([A-Z])/g, "$1_$2"),
		Str.replace(/([A-Z])([A-Z][a-z])/g, "$1_$2"),
		Str.toLowerCase,
		Str.split(/[_$0-9]+/),
	)
	return (
		Arr.some(contains, (part) => Str.includes(part)(compact)) ||
		Arr.contains(words, compact) ||
		Arr.some(
			parts,
			(part) =>
				Arr.contains(words, part) ||
				Arr.some(wordAffixes, (affix) => Str.startsWith(affix)(part) || Str.endsWith(affix)(part)),
		)
	)
}
