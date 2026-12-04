import { FastifyInstance } from "fastify";
import { pool } from "../db";
import { ADMIN_ONLY_ERROR, getIdentity, requireHubAdmin } from "../identity";
import { getSettingsView, setSetting } from "../settings";
import { getVoiceSettings, learnedVoiceCounts, setVoiceSettings } from "../voices";
import { currentVoiceCheck, enqueueVoiceCheck } from "../transcribeQueue";

export interface SaveBody {
  anthropicKey?: string;
  reportInstructions?: string;
  reportExample?: string;
  voiceMode?: string;
  voiceThreshold?: number;
}

/** The API key (never blank: blank means "keep it") or either voice recognition choice. */
export function changesTechnicalSetup(s: SaveBody): boolean {
  return (typeof s.anthropicKey === "string" && s.anthropicKey.trim() !== "")
    || s.voiceMode !== undefined || s.voiceThreshold !== undefined;
}

export async function settingsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/settings", async () => {
    try {
      const voice = await getVoiceSettings(pool);
      return {
        ok: true,
        ...(await getSettingsView(pool)),
        voiceMode: voice.mode,
        voiceThreshold: voice.threshold,
        voicePeople: (await learnedVoiceCounts(pool)).size,
        voiceCheck: await currentVoiceCheck(),
      };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  });

  // The report style is anyone's to edit. The "Technical setup" part of the
  // page (the API key, and how voices are recognised for every meeting) is a
  // hub administrator's, and a request that touches it saves nothing otherwise.
  app.post("/api/settings", async (req, reply) => {
    try {
      const s = (req.body ?? {}) as SaveBody;
      if (changesTechnicalSetup(s) && !getIdentity(req).isAdmin)
        return reply.code(403).send({ ok: false, error: ADMIN_ONLY_ERROR });
      if (s.anthropicKey && s.anthropicKey.trim())
        await setSetting(pool, "anthropic_api_key", s.anthropicKey.trim());
      // Report style: sent together, and an empty value clears it.
      if (typeof s.reportInstructions === "string")
        await setSetting(pool, "report_instructions", s.reportInstructions.trim());
      if (typeof s.reportExample === "string")
        await setSetting(pool, "report_example", s.reportExample.trim());
      const voiceError = await setVoiceSettings(pool, { mode: s.voiceMode, threshold: s.voiceThreshold });
      if (voiceError) return { ok: false, error: voiceError };
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  });

  // Learn voices from past meetings and measure how well they match.
  app.post("/api/voices/check", { preHandler: requireHubAdmin }, async () => {
    const started = await enqueueVoiceCheck();
    return started ? { ok: true } : { ok: false, error: "A check is already running." };
  });
}
