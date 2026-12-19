import { expect, it } from "vitest"
import { classifyEmailDomain, emailDomainOf, isFreeMail } from "./email-class"

it("isFreeMail", () => {
	// recognizes free mail providers
	for (const domain of [
		"outlook.es",
		"yahoo.com.br",
		"gmx.ch",
		"mail.gmail.com",
		"abc.privaterelay.appleid.com",
		"foxmail.com",
	]) {
		expect.soft(isFreeMail(domain), domain).toBe(true)
	}

	// distinguishes company domains
	for (const domain of ["live.acme.com", "outlookventures.com", "acme.io"]) {
		expect.soft(isFreeMail(domain), domain).toBe(false)
	}
})

it("classifyEmailDomain", () => {
	// classifies work addresses
	for (const domain of ["acme.io", "mail.acme.co.uk", "outlookventures.com", "maple.dev"]) {
		expect.soft(classifyEmailDomain(domain), domain).toBe("work")
	}

	// classifies personal addresses
	for (const domain of ["gmail.com", "yahoo.com.br", "proton.me", "abc.privaterelay.appleid.com"]) {
		expect.soft(classifyEmailDomain(domain), domain).toBe("personal")
	}

	// classes a throwaway inbox as personal
	expect.soft(classifyEmailDomain("mailinator.com")).toBe("personal")

	// ignores case and surrounding whitespace
	expect.soft(classifyEmailDomain(" GMail.COM ")).toBe("personal")
	expect.soft(classifyEmailDomain("Acme.IO")).toBe("work")

	// skips unclassifiable domains
	for (const domain of [undefined, null, "", "   ", "localhost"]) {
		expect.soft(classifyEmailDomain(domain), String(domain)).toBeUndefined()
	}
})

it("emailDomainOf", () => {
	// reads the lowercase domain after the last @
	expect.soft(emailDomainOf("Jane.Doe@Acme.IO")).toBe("acme.io")
	expect.soft(emailDomainOf('"odd@local"@gmail.com ')).toBe("gmail.com")

	// ignores malformed addresses
	for (const address of [undefined, null, "", "jane", "jane@", "+15551234567"]) {
		expect.soft(emailDomainOf(address), String(address)).toBeUndefined()
	}
})
