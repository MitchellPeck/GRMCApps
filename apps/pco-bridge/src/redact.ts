// Fixtures are committed, so anything that could identify a person is blanked.
const CONTACT_KEY = /email|phone|street|address|mobile/i;
const EMAIL = /[^\s@<>"']+@[^\s@<>"']+\.[a-z]{2,}/gi;
// 10-digit North American numbers in the usual spellings; ids and dates don't match
// because they lack the separators.
const PHONE = /(\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/g;

export function redact(v: any): any {
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === "object") {
    const out: any = {};
    for (const [k, x] of Object.entries(v)) {
      out[k] = CONTACT_KEY.test(k) && x !== null && typeof x !== "object" && x !== "" ? "redacted" : redact(x);
    }
    return out;
  }
  if (typeof v === "string") return v.replace(EMAIL, "redacted").replace(PHONE, "redacted");
  return v;
}
