// The safety stop (pure): which planned changes wait for a person's OK.
import type { Op, SentState } from "./diff";

export interface Planned { breezeId: string; name: string; ops: Op[]; create: boolean }

const patchOf = (p: Planned) => p.ops.find((o): o is Extract<Op, { kind: "patch" }> => o.kind === "patch");
const setsInactive = (p: Planned) => patchOf(p)?.attrs.status === "inactive";

export function flagReason(p: Planned, sent: SentState | null): string | null {
  if (p.create || !sent) return null;
  const patch = patchOf(p);
  if (!patch) return null;
  for (const k of ["first_name", "last_name"]) {
    const before = sent.attrs[k];
    if (k in patch.attrs && before !== null && before !== undefined && String(before) !== "" && String(before) !== String(patch.attrs[k] ?? ""))
      return "name change";
  }
  return setsInactive(p) ? "set inactive" : null;
}

/** A run touching this many people at once is more likely a bad read or mapping than real edits. */
export function holdWholeRun(planned: Planned[], limits: { people: number; inactive: number }): string | null {
  const changing = planned.filter((p) => p.ops.length > 0 || p.create).length;
  if (changing > limits.people) return `${changing} people would change at once`;
  const inactive = planned.filter(setsInactive).length;
  if (inactive > limits.inactive) return `${inactive} people would be set inactive at once`;
  return null;
}
