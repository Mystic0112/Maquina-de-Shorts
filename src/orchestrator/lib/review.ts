// "Modo revisão" (config pipeline.reviewBeforeRender): the run stops AFTER the content stages (01..05b) and BEFORE
// 06-renderVideo so a person can review it. Life cycle (state in context.json "review"):
//   (no review) -> awaiting   runPipeline stops, exit code EXIT_REVIEW; nothing is rendered or published
//   awaiting    -> approved   approveReview() (npm run review -- approve <runId>, or the panel); does NOT start anything
//   approved    -> rendered   `npm run review -- render <runId>` / `npm run stage -- 06-renderVideo --run <runId>` /
//                             `npm run pipeline -- --resume <runId>` (the last one goes on to 07 and 08 as usual)
//   awaiting    -> discarded  discardReview(): recorded as a rejection, never rendered, cleaned by the normal retention
// Approving never publishes: 08 still obeys upload.enabled / instagram.enabled, which only the owner turns on.
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunContext, RunReview, StageName } from "../types.js";
import { loadConfig, paths } from "./config.js";
import { RUN_ID_PATTERN } from "./recentTopics.js";
import { readContextFile, saveRunContext } from "./runContext.js";
import { writeFileAtomic } from "./fileLock.js";

/** The first stage that must not run before the review is approved (06, and so 07/08 after it). */
export const REVIEW_BEFORE_STAGE: StageName = "06-renderVideo";
const GUARDED_STAGES: readonly StageName[] = ["06-renderVideo", "07-generateMetadata", "08-uploadYouTube"];

export const reviewBeforeRenderEnabled = (): boolean => loadConfig().pipeline?.reviewBeforeRender === true;

/** Pure: must this run stop before the render? A review already in the context wins over the current config. */
export function needsReview(ctx: RunContext, enabled: boolean): boolean {
  return ctx.review ? ctx.review.status !== "approved" : enabled;
}

/** 06/07/08 of a run whose review is not approved (also blocks `npm run stage -- 06-renderVideo`). */
export function isBlockedByReview(ctx: RunContext, stage: StageName): boolean {
  return GUARDED_STAGES.includes(stage) && !!ctx.review && ctx.review.status !== "approved";
}

export function reviewPendingMessage(runId: string): string {
  return (
    `A execução ${runId} está aguardando a sua revisão antes do render: revise no painel (aba Execuções) e aprove ali, ` +
    `ou rode: npm run review -- approve ${runId}. Aprovar não publica nada; depois, para renderizar: ` +
    `npm run review -- render ${runId} (ou npm run pipeline -- --resume ${runId}).`
  );
}

/** Thrown to stop a run for review: not a failure (exit code EXIT_REVIEW), no new topic is tried. */
export class ReviewPendingError extends Error {
  constructor(readonly ctx: RunContext) {
    super(reviewPendingMessage(ctx.runId));
    this.name = "ReviewPendingError";
  }
}

/** Marks the run as awaiting review (once; a resumed run keeps its original time) and stops it. */
export async function holdForReview(ctx: RunContext): Promise<never> {
  if (ctx.review) throw new ReviewPendingError(ctx);
  const held: RunContext = { ...ctx, review: { status: "awaiting", at: new Date().toISOString() } };
  await saveRunContext(held);
  throw new ReviewPendingError(held);
}

/** A problem the caller can show as is; `status` maps to the HTTP code of the panel routes. */
export class ReviewError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409 = 409,
  ) {
    super(message);
    this.name = "ReviewError";
  }
}

async function loadRun(runId: string, root: string): Promise<RunContext> {
  if (!RUN_ID_PATTERN.test(runId)) throw new ReviewError("Identificador de execução inválido.", 404);
  const file = join(root, runId, "context.json");
  if (!existsSync(file)) throw new ReviewError("Execução não encontrada.", 404);
  return { ...(await readContextFile(file)), runId, runDir: join(root, runId) };
}

export const loadReviewRun = loadRun;

/** Marks the review approved (idempotent). Starts nothing: the render is a separate, explicit step. */
export async function approveReview(runId: string, root: string = paths.renderOutput): Promise<RunContext> {
  const ctx = await loadRun(runId, root);
  if (ctx.rejection) throw new ReviewError("Esta execução foi reprovada e não pode ser aprovada.");
  if (!ctx.review) throw new ReviewError("Esta execução não está em revisão.");
  if (ctx.review.status === "approved") return ctx;
  const next: RunContext = { ...ctx, review: { ...ctx.review, status: "approved", approvedAt: new Date().toISOString() } };
  await saveRunContext(next);
  return next;
}

/** Gives up on the run: recorded as a rejection (nothing is rendered; retention cleans it up like any failed run). */
export async function discardReview(runId: string, root: string = paths.renderOutput): Promise<RunContext> {
  const ctx = await loadRun(runId, root);
  if (ctx.render) throw new ReviewError("Esta execução já foi renderizada.");
  if (!ctx.review) throw new ReviewError("Esta execução não está em revisão.");
  const { review: _review, ...rest } = ctx;
  const next: RunContext = { ...rest, rejection: { stage: REVIEW_BEFORE_STAGE, reason: "Descartada na revisão antes do render", retryable: false } };
  await saveRunContext(next);
  return next;
}

export interface ReviewListItem {
  runId: string;
  title: string | null;
  status: RunReview["status"];
  /** When the run stopped for review. */
  at: string;
  approvedAt?: string;
  sceneCount: number | null;
}

/** Runs with a pending review (awaiting, or approved but not rendered yet), newest first. Tolerant of broken runs. */
export async function listReviews(root: string = paths.renderOutput): Promise<ReviewListItem[]> {
  if (!existsSync(root)) return [];
  const items: ReviewListItem[] = [];
  for (const runId of (await readdir(root)).filter((d) => RUN_ID_PATTERN.test(d))) {
    try {
      const ctx = JSON.parse(await readFile(join(root, runId, "context.json"), "utf8")) as RunContext;
      if (!ctx.review || ctx.render || ctx.rejection) continue;
      items.push({
        runId,
        title: ctx.script?.title ?? null,
        status: ctx.review.status,
        at: ctx.review.at,
        ...(ctx.review.approvedAt ? { approvedAt: ctx.review.approvedAt } : {}),
        sceneCount: ctx.script?.scenes?.length ?? null,
      });
    } catch {
      // unreadable or half-written run: not our business
    }
  }
  return items.sort((a, b) => b.at.localeCompare(a.at));
}

/* ---------- state of the render started after the approval (one at a time per run) ---------- */

export interface ReviewRenderState {
  state: "running" | "ok" | "failed";
  pid?: number;
  startedAt: string;
  finishedAt?: string;
  /** Short, secret-free text. */
  message?: string;
}

/** A "running" render older than this (render.totalTimeoutSeconds is 10 min by default) is treated as dead. */
export const RENDER_STALE_MS = 45 * 60_000;
export const RENDER_STATE_FILE = "review.render.json";
export const RENDER_LOCK_FILE = "review.render.lock";

export async function writeRenderState(runDir: string, state: ReviewRenderState): Promise<void> {
  await writeFileAtomic(join(runDir, RENDER_STATE_FILE), `${JSON.stringify(state, null, 2)}\n`);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Last known render state; a "running" one whose process vanished (or is too old) comes back as failed. */
export async function readRenderState(runDir: string, now: number = Date.now()): Promise<ReviewRenderState | null> {
  let state: ReviewRenderState;
  try {
    state = JSON.parse(await readFile(join(runDir, RENDER_STATE_FILE), "utf8")) as ReviewRenderState;
  } catch {
    return null;
  }
  if (!["running", "ok", "failed"].includes(state.state) || typeof state.startedAt !== "string") return null;
  if (state.state === "running") {
    const old = now - (Date.parse(state.startedAt) || 0) > RENDER_STALE_MS;
    if (old || (typeof state.pid === "number" && !pidAlive(state.pid))) {
      return { state: "failed", startedAt: state.startedAt, message: "O render foi interrompido antes de terminar. Renderize outra vez." };
    }
  }
  return state;
}
