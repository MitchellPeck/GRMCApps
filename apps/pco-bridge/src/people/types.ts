export interface Email { address: string; primary: boolean }
/** kind: "mobile" | "home" | "work" | "other" */
export interface Phone { number: string; kind: string; primary: boolean }
export interface Address { street: string; city: string; state: string; zip: string; kind: string; primary: boolean }

export interface BreezePerson {
  breezeId: string;
  firstName: string;
  lastName: string;
  nickname: string;
  middleName: string;
  familyId: string | null;
  familyRole: "head" | "spouse" | "child" | "other" | null;
  /** details key -> display value. Keys are field ids, plus "birthdate", "grade" and "family_role". Pick-lists give the option text. */
  fields: Record<string, string>;
  emails: Email[];
  phones: Phone[];
  addresses: Address[];
  /** Path on Breeze's file host; null when Breeze shows a placeholder. */
  photo?: string | null;
}

/** valueKey: where the value lives in BreezePerson.fields (the field id, or "birthdate"/"grade" for those types). */
export interface BreezeField { id: string; name: string; type: string; options: string[]; valueKey: string }
