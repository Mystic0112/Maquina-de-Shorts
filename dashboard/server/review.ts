// Revisão antes do render (config pipeline.reviewBeforeRender), JSON only. The logic lives in
// src/orchestrator/lib/review.ts (shared with `npm run review`); this file is just the HTTP face of it.
// Nothing here publishes: approving only marks the run; the render (stage 06 only) runs in a separate child process
// that holds a per-run lock, so two clicks (or the panel and a terminal) never render the same run twice.
import { spawn } from "node:child_process";
import { join } from "node:path";
import express, { type NextFunction, type Request, type Response, type Router } from "express";
import { paths as pipelinePaths } from "../../src/orchestrator/lib/config.js";
import {
  approveReview,
  listReviews,
  loadReviewRun,
  readRenderState,
  ReviewError,
  writeRenderState,
  type ReviewListItem,
  type ReviewRenderState,
} from "../../src/orchestrator/lib/review.js";
import { projectRoot } from "./config.js";

const TSX_CLI = join(projectRoot, "node_modules", "tsx", "dist", "cli.mjs");
const REVIEW_SCRIPT = join(projectRoot, "scripts", "review.ts");

/** What the client sees of a re-render: idle = never started (or nothing to report). */
export type ReviewRenderView = Partial<Pick<ReviewRenderState, "startedAt" | "finishedAt" | "message">> & { state: "idle" | ReviewRenderState["state"] };

export interface ReviewDeps {
  /** render_output folder (tests point it at a temp dir). */
  root?: string;
  /** Starts `npm run review -- render <runId>` in its own process; resolves with the exit code when it ends. */
  startRender?: (runId: string) => Promise<number>;
  now?: () => number;
}

/** The default: tsx in a child process (same way platform.ts runs the provider test). */
function spawnRender(runId: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [TSX_CLI, REVIEW_SCRIPT, "render", runId], { cwd: projectRoot, stdio: "ignore", windowsHide: true });
    child.on("error", () => resolve(1));
    child.on("close", (code) => resolve(code ?? 1));
  });
}

const noStore = (_req: Request, res: Response, next: NextFunction): void => {
  res.set("Cache-Control", "no-store");
  next();
};
const jsonOnly = (req: Request, res: Response, next: NextFunction): void => {
  if (req.is("application/json")) return next();
  res.status(415).json({ ok: false, message: "Use Content-Type: application/json" });
};

/** Mounted at /api/review. */
export function reviewRouter(deps: ReviewDeps = {}): Router {
  const root = deps.root ?? pipelinePaths.renderOutput;
  const startRender = deps.startRender ?? spawnRender;
  const now = deps.now ?? Date.now;
  /** Renders this server started and that have not ended yet (covers the gap before the child writes its own state). */
  const starting = new Map<string, string>();

  async function renderView(runId: string, runDir: string): Promise<ReviewRenderView> {
    const startedAt = starting.get(runId);
    if (startedAt) return { state: "running", startedAt };
    const state = await readRenderState(runDir, now());
    return state ? { state: state.state, startedAt: state.startedAt, ...(state.finishedAt ? { finishedAt: state.finishedAt } : {}), ...(state.message ? { message: state.message } : {}) } : { state: "idle" };
  }

  const fail = (res: Response, error: unknown): void => {
    if (error instanceof ReviewError) {
      res.status(error.status).json({ ok: false, message: error.message });
      return;
    }
    throw error;
  };

  const router = express.Router();
  router.use(noStore);

  router.get("/", async (_req, res) => {
    const items = await listReviews(root);
    const runs: (ReviewListItem & { render: ReviewRenderView })[] = await Promise.all(items.map(async (i) => ({ ...i, render: await renderView(i.runId, join(root, i.runId)) })));
    res.json({ runs });
  });

  router.post("/:runId/approve", jsonOnly, async (req, res) => {
    try {
      const ctx = await approveReview(String(req.params["runId"]), root);
      res.json({ ok: true, message: "Revisão aprovada. Nada foi renderizado nem publicado ainda.", review: ctx.review });
    } catch (error) {
      fail(res, error);
    }
  });

  router.post("/:runId/render", jsonOnly, async (req, res) => {
    const runId = String(req.params["runId"]);
    try {
      const ctx = await loadReviewRun(runId, root);
      if (ctx.rejection) throw new ReviewError("Esta execução foi reprovada e não pode ser renderizada.");
      if (ctx.review?.status !== "approved") throw new ReviewError("Aprove a revisão antes de renderizar.");
      if (ctx.render) throw new ReviewError("Este vídeo já foi renderizado.");
      const current = await renderView(runId, ctx.runDir);
      if (current.state === "running") throw new ReviewError("Já há um render desta execução em andamento.");
      const startedAt = new Date(now()).toISOString();
      starting.set(runId, startedAt);
      void startRender(runId)
        .then(async (code) => {
          // The child writes its own result; this only covers a child that died before writing anything.
          if (code !== 0 && code !== 2) {
            const state = await readRenderState(ctx.runDir, now());
            if (!state || state.state === "running") {
              await writeRenderState(ctx.runDir, { state: "failed", startedAt, finishedAt: new Date(now()).toISOString(), message: `O processo do render terminou com o código ${code}.` });
            }
          }
        })
        .catch(() => undefined)
        .finally(() => starting.delete(runId));
      res.status(202).json({ ok: true, message: `Render iniciado. Acompanhe em /api/review/${runId}/status.`, render: { state: "running", startedAt } });
    } catch (error) {
      fail(res, error);
    }
  });

  router.get("/:runId/status", async (req, res) => {
    try {
      const ctx = await loadReviewRun(String(req.params["runId"]), root);
      res.json({
        runId: ctx.runId,
        review: ctx.review ?? null,
        rendered: !!ctx.render,
        rejected: !!ctx.rejection,
        render: await renderView(ctx.runId, ctx.runDir),
      });
    } catch (error) {
      fail(res, error);
    }
  });

  return router;
}

/** The review API alone (so tests can drive the real routes without the whole panel). */
export function reviewApp(deps: ReviewDeps = {}): express.Express {
  const app = express();
  app.use("/api/review", reviewRouter(deps));
  return app;
}
