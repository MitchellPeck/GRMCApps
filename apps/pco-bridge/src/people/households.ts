// Households: filled in by Task 9.
import { Pool } from "pg";
import type { PcoCfg } from "../pco";
import type { BreezePerson } from "./types";

export async function syncHouseholds(_db: Pool, _cfg: PcoCfg, _people: BreezePerson[], _deps: unknown): Promise<number> {
  return 0;
}
