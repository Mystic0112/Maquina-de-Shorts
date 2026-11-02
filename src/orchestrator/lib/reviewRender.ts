// Renders (stage 06 only) a run whose review was approved. One at a time per run: a lock file in the run dir makes a
// second start (panel + terminal, or two clicks) fail fast instead of rendering twice. Never goes on to 07/08, so it
// never publishes; `npm run pipeline -- --resume <runId>` does that, under the usual upload.enabled rules.
import { join } from "node:path";
import type { RunContext } from "../types.js";
import { paths } from "./config.js";
import { LockTimeoutError, withFileLock } from "./fileLock.js";
import { redactSecrets } from "./redact.js";
import { loadReviewRun, RENDER_LOCK_FILE, RENDER_STALE_MS, ReviewError, writeRenderState } from "./review.js";
import { executeStage, findStage } from "../runPipeline.js";

export interface RenderApprovedOptions {
  root?: string;
  /** Runs the stage; the default is the real 06-renderVideo. */
  execute?: (ctx: RunContext) => Promise<RunContext>;
}

export async function renderApproved(runId: string, options: RenderApprovedOptions = {}): Promise<RunContext> {
  const root = options.root ?? paths.renderOutput;
  const execute = options.execute ?? ((ctx: RunContext) => executeStage(findStage("06-renderVideo"), ctx));
  const ctx = await loadReviewRun(runId, root);
  if (ctx.rejection) throw new ReviewError("Esta execução foi reprovada e não pode ser renderizada.");
  if (ctx.review?.status !== "approved") throw new ReviewError("Aprove a revisão antes de renderizar.");
  if (ctx.render) throw new ReviewError("Este vídeo já foi renderizado.");
  try {
    return await withFileLock(join(ctx.runDir, RENDER_LOCK_FILE), { staleMs: RENDER_STALE_MS, waitMs: 1 }, async () => {
      const startedAt = new Date().toISOString();
      await writeRenderState(ctx.runDir, { state: "running", pid: process.pid, startedAt });
      try {
        const done = await execute(ctx);
        await writeRenderState(ctx.runDir, { state: "ok", startedAt, finishedAt: new Date().toISOString(), message: "Render concluído." });
        return done;
      } catch (error) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 300);
        await writeRenderState(ctx.runDir, { state: "failed", startedAt, finishedAt: new Date().toISOString(), message });
        throw error;
      }
    });
  } catch (error) {
    if (error instanceof LockTimeoutError) throw new ReviewError("Já há um render desta execução em andamento.");
    throw error;
  }
}
