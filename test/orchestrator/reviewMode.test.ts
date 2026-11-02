import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { paths, PipelineConfigSchema } from "../../src/orchestrator/lib/config.js";
import { ReviewError, approveReview, discardReview, listReviews, needsReview, readRenderState, reviewPendingMessage } from "../../src/orchestrator/lib/review.js";
import { renderApproved } from "../../src/orchestrator/lib/reviewRender.js";
import { loadRecentSubjects } from "../../src/orchestrator/lib/recentTopics.js";
import { resolveRetention, retentionAction } from "../../src/orchestrator/lib/retention.js";
import { saveRunContext } from "../../src/orchestrator/lib/runContext.js";
import { EXIT_QUALITY_GATE, EXIT_QUOTA, EXIT_REVIEW, assertNotRejected, executeStage, fixtureContent, runPipeline, STAGES } from "../../src/orchestrator/runPipeline.js";
import { ReviewPendingError } from "../../src/orchestrator/lib/review.js";
import type { RunContext, Script } from "../../src/orchestrator/types.js";

const flag = vi.hoisted(() => ({ on: false }));
// The option comes from the config file in real life; the tests flip it here.
vi.mock("../../src/orchestrator/lib/review.js", async (original) => ({
  ...(await original<typeof import("../../src/orchestrator/lib/review.js")>()),
  reviewBeforeRenderEnabled: () => flag.on,
}));
// runPipeline prunes old runs at start: never let a test touch real ones.
vi.mock("../../src/orchestrator/lib/retention.js", async (original) => ({
  ...(await original<typeof import("../../src/orchestrator/lib/retention.js")>()),
  pruneRuns: async () => ({ deletedRuns: [], trimmedRuns: [], errors: [] }),
}));

const SCRIPT: Script = { title: "Vulcões que mudam o clima do planeta", overlayText: "T", hook: "h", cta: "", language: "pt-BR", scenes: [{ narration: "n", footageQuery: "q" }] };

describe("exit codes", () => {
  it("EXIT_REVIEW is its own code (5) and loop.ps1 treats it as a success that never trips the quota stop", () => {
    expect(EXIT_REVIEW).toBe(5);
    expect(new Set([0, 1, EXIT_QUALITY_GATE, EXIT_QUOTA, EXIT_REVIEW]).size).toBe(5);
    const loop = readFileSync(join(paths.root, "scripts", "loop.ps1"), "utf8");
    expect(loop).toMatch(/\$ExitReview = 5\b/);
    // not a failure: the line that counts consecutive failures leaves it out
    expect(loop).toMatch(/\$code -ne 0 -and \$code -ne 3 -and \$code -ne \$ExitReview\) \{ \$failures \+= 1 \}/);
    // the stop-on-quota pattern of the loop (PowerShell -match is case-insensitive) must not match what the pipeline prints
    const quotaPattern = /\$QuotaPattern = '([^']+)'/.exec(loop)?.[1];
    expect(quotaPattern).toBeTruthy();
    const message = `Parada antes do render: execução aguardando revisão (x). ${reviewPendingMessage("20261102-120000-ab12")}`;
    expect(new RegExp(quotaPattern!, "i").test(message)).toBe(false);
    expect(readFileSync(join(paths.root, "scheduler", "run_once.ps1"), "utf8")).toMatch(/\$EXIT_REVIEW = 5\b/);
  });
});

describe("config pipeline.reviewBeforeRender", () => {
  it("is optional (old config files stay valid and mean automatic) and must be a boolean", () => {
    const current = JSON.parse(readFileSync(paths.fromRoot("config/pipeline.config.json"), "utf8")) as Record<string, unknown>;
    const parse = (pipeline: unknown) => PipelineConfigSchema.safeParse({ ...current, pipeline });
    expect(parse(undefined).success).toBe(true);
    expect(parse({ maxScriptAttempts: 2 }).success).toBe(true);
    expect(parse({ reviewBeforeRender: true })).toMatchObject({ success: true, data: { pipeline: { reviewBeforeRender: true } } });
    expect(parse({ reviewBeforeRender: "sim" }).success).toBe(false);
  });
});

describe("runPipeline with reviewBeforeRender", () => {
  const originalLoads = STAGES.map((s) => s.load);
  const originalPaths = { renderOutput: paths.renderOutput, logs: paths.logs };
  let renderOutput = "";
  let counts: Record<string, number> = {};

  beforeEach(() => {
    flag.on = false;
    const tmp = mkdtempSync(join(tmpdir(), "review-mode-"));
    renderOutput = join(tmp, "render_output");
    Object.assign(paths, { renderOutput, logs: join(tmp, "logs") });
    counts = {};
    const fake = (name: string, fn: (ctx: RunContext) => RunContext) => {
      const stage = STAGES.find((s) => s.name === name)!;
      stage.load = async () => async (ctx: RunContext) => ((counts[name] = (counts[name] ?? 0) + 1), fn(ctx));
    };
    fake("01-pickTopic", (c) => ({ ...c, topic: { categoryId: "c", categoryLabel: "C", seedPrompt: "s", format: "lista" } }));
    fake("02-generateScript", (c) => ({ ...c, script: SCRIPT }));
    fake("02b-factCheck", (c) => ({ ...c, factCheck: { verdict: "pass", rounds: 1, claimsChecked: 0, claims: [], corrections: [], sources: [], searchQueries: [] } }));
    fake("03-fetchFootage", (c) => ({ ...c, footage: [{ sceneIndex: 0, path: "/f.jpg", kind: "image", durationSeconds: 3, width: 1, height: 1, source: "s", sourceUrl: "", creator: "", license: "CC0" }] }));
    fake("04-synthesizeVoice", (c) => ({ ...c, narration: { audioPath: "/n.wav", durationMs: 1000, words: [] } }));
    fake("05-buildCaptions", (c) => ({ ...c, captions: { cues: [], scenes: [] } }));
    fake("05b-planEdits", (c) => c); // disabled in real life: leaves ctx.edits unset, so it "re-runs" on resume
    fake("06-renderVideo", (c) => ({ ...c, render: { videoPath: "/final.mp4", durationSeconds: 60, width: 1080, height: 1920 } }));
    fake("07-generateMetadata", (c) => ({ ...c, metadata: { title: "t", description: "d", tags: [], categoryId: "27", defaultLanguage: "pt-BR", defaultAudioLanguage: "pt-BR" } }));
    fake("08-uploadYouTube", (c) => ({ ...c, upload: { status: "skipped-disabled", requestedPrivacyStatus: "private" } }));
  });
  afterEach(() => {
    STAGES.forEach((s, i) => (s.load = originalLoads[i]!));
    Object.assign(paths, originalPaths);
  });

  const runs = (): string[] => (existsSync(renderOutput) ? readdirSync(renderOutput) : []);
  const saved = (runId: string): RunContext => JSON.parse(readFileSync(join(renderOutput, runId, "context.json"), "utf8")) as RunContext;
  const stopped = async (options: Parameters<typeof runPipeline>[0] = {}): Promise<ReviewPendingError> => {
    const error = await runPipeline(options).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReviewPendingError);
    return error as ReviewPendingError;
  };

  it("option off: nothing changes (all stages run once, no review in the context)", async () => {
    const ctx = await runPipeline({});
    expect(counts).toMatchObject({ "01-pickTopic": 1, "06-renderVideo": 1, "07-generateMetadata": 1, "08-uploadYouTube": 1 });
    expect(ctx.review).toBeUndefined();
    expect(saved(ctx.runId).review).toBeUndefined();
    expect(ctx.render).toBeTruthy();
  });

  it("option on: stops after 05b and before 06, saves review.awaiting, does not retry the topic", async () => {
    flag.on = true;
    const before = Date.now();
    const error = await stopped();
    const id = error.ctx.runId;
    expect(counts).toEqual({ "01-pickTopic": 1, "02-generateScript": 1, "02b-factCheck": 1, "03-fetchFootage": 1, "04-synthesizeVoice": 1, "05-buildCaptions": 1, "05b-planEdits": 1 });
    expect(runs()).toEqual([id]); // no new topic, no new run directory
    const ctx = saved(id);
    expect(ctx.review).toMatchObject({ status: "awaiting" });
    expect(Date.parse(ctx.review!.at)).toBeGreaterThanOrEqual(before - 1000);
    expect(ctx.render).toBeUndefined();
    expect(ctx.rejection).toBeUndefined();
    expect(error.message).toContain(`npm run review -- approve ${id}`);
    expect(error.message).toMatch(/não publica/);
  });

  it("--resume without approval stops again with the same message and does not run 06/07/08", async () => {
    flag.on = true;
    const first = await stopped();
    const id = first.ctx.runId;
    const at = saved(id).review!.at;
    const again = await stopped({ resume: id });
    expect(again.message).toBe(first.message);
    expect(saved(id).review!.at).toBe(at); // the original time is kept
    expect(counts["06-renderVideo"]).toBeUndefined();
    expect(counts["07-generateMetadata"]).toBeUndefined();
    expect(runs()).toEqual([id]);
    // the owner turning the option off does not release a run that is already waiting
    flag.on = false;
    await stopped({ resume: id });
    expect(counts["06-renderVideo"]).toBeUndefined();
  });

  it("after approveReview, --resume goes on to the end without redoing the content", async () => {
    flag.on = true;
    const id = (await stopped()).ctx.runId;
    const approved = await approveReview(id, renderOutput);
    expect(approved.review).toMatchObject({ status: "approved" });
    expect(approved.review!.approvedAt).toBeTruthy();
    expect(approved.render).toBeUndefined(); // approving renders nothing
    expect(counts["06-renderVideo"]).toBeUndefined();
    const done = await runPipeline({ resume: id });
    expect(done.render).toBeTruthy();
    expect(done.review?.status).toBe("approved");
    expect(counts["01-pickTopic"]).toBe(1);
    expect(counts["02-generateScript"]).toBe(1);
    expect(counts["06-renderVideo"]).toBe(1);
    expect(counts["07-generateMetadata"]).toBe(1);
    expect(counts["08-uploadYouTube"]).toBe(1);
    expect(runs()).toEqual([id]);
  });

  it("--until before the render never stops for review", async () => {
    flag.on = true;
    const ctx = await runPipeline({ until: "05-buildCaptions" });
    expect(ctx.review).toBeUndefined();
    expect(counts["06-renderVideo"]).toBeUndefined();
  });

  it("executeStage (npm run stage) cannot render, generate metadata or publish a run in review", async () => {
    flag.on = true;
    const held = (await stopped()).ctx;
    for (const name of ["06-renderVideo", "07-generateMetadata", "08-uploadYouTube"]) {
      await expect(executeStage(STAGES.find((s) => s.name === name)!, held)).rejects.toBeInstanceOf(ReviewPendingError);
    }
    expect(counts["06-renderVideo"]).toBeUndefined();
    expect(counts["08-uploadYouTube"]).toBeUndefined();
    await executeStage(STAGES.find((s) => s.name === "05-buildCaptions")!, held); // earlier stages stay usable
    await executeStage(STAGES.find((s) => s.name === "06-renderVideo")!, { ...held, review: { ...held.review!, status: "approved" } });
    expect(counts["06-renderVideo"]).toBe(1);
  });

  it("needsReview: an existing review wins over the config; a fixture never carries one", () => {
    const base: RunContext = { runId: "r", runDir: "/r", createdAt: "x" };
    expect(needsReview(base, false)).toBe(false);
    expect(needsReview(base, true)).toBe(true);
    expect(needsReview({ ...base, review: { status: "awaiting", at: "x" } }, false)).toBe(true);
    expect(needsReview({ ...base, review: { status: "approved", at: "x" } }, true)).toBe(false);
    expect("review" in fixtureContent({ ...base, review: { status: "awaiting", at: "x" } })).toBe(false);
  });

  it("a run waiting for review still counts for the anti-duplicate diary", async () => {
    flag.on = true;
    await stopped();
    const recent = await loadRecentSubjects();
    expect(recent.map((s) => s.title)).toContain(SCRIPT.title);
  });

  it("discardReview records a rejection: it is listed no more and can never be resumed", async () => {
    flag.on = true;
    const id = (await stopped()).ctx.runId;
    expect((await listReviews(renderOutput)).map((i) => i.runId)).toEqual([id]);
    const discarded = await discardReview(id, renderOutput);
    expect(discarded.review).toBeUndefined();
    expect(discarded.rejection).toMatchObject({ stage: "06-renderVideo", retryable: false });
    expect(await listReviews(renderOutput)).toEqual([]);
    expect(() => assertNotRejected(discarded)).toThrow();
    await expect(runPipeline({ resume: id })).rejects.not.toBeInstanceOf(ReviewPendingError);
    await expect(approveReview(id, renderOutput)).rejects.toBeInstanceOf(ReviewError);
  });

  it("approve / discard refuse what is not in review, unknown runs and bad ids", async () => {
    const ctx = await runPipeline({}); // automatic run, already rendered
    await expect(approveReview(ctx.runId, renderOutput)).rejects.toMatchObject({ status: 409 });
    await expect(discardReview(ctx.runId, renderOutput)).rejects.toMatchObject({ status: 409 });
    await expect(approveReview("20261102-120000-ffff", renderOutput)).rejects.toMatchObject({ status: 404 });
    await expect(approveReview("../etc", renderOutput)).rejects.toMatchObject({ status: 404 });
  });
});

describe("retention never deletes a run waiting for review", () => {
  const settings = resolveRetention(undefined);
  const old = "2026-01-01T00:00:00.000Z";
  const now = new Date("2026-11-02T12:00:00.000Z");
  const base: RunContext = { runId: "20260101-000000-ab12", runDir: "/r", createdAt: old, script: SCRIPT };

  it("keeps awaiting and approved-not-rendered runs however old; others are deleted as before", () => {
    expect(retentionAction({ ...base, review: { status: "awaiting", at: old } }, new Date(old), now, settings)).toBe("keep");
    expect(retentionAction({ ...base, review: { status: "approved", at: old } }, new Date(old), now, settings)).toBe("keep");
    expect(retentionAction(base, new Date(old), now, settings)).toBe("delete-run"); // unfinished run without review: as before
    // a discarded review is a rejection: normal cleanup
    expect(retentionAction({ ...base, rejection: { stage: "06-renderVideo", reason: "x", retryable: false } }, new Date(old), now, settings)).toBe("delete-run");
  });

  it("pruneRuns leaves the folder of a waiting run alone", async () => {
    const root = mkdtempSync(join(tmpdir(), "review-prune-"));
    try {
      for (const [id, review] of [["20260101-000000-aaaa", true], ["20260101-000000-bbbb", false]] as const) {
        await mkdir(join(root, id), { recursive: true });
        await saveRunContext({ ...base, runId: id, runDir: join(root, id), ...(review ? { review: { status: "awaiting" as const, at: old } } : {}) });
      }
      const { pruneRuns } = await vi.importActual<typeof import("../../src/orchestrator/lib/retention.js")>("../../src/orchestrator/lib/retention.js"); // the mock above is for runPipeline
      const summary = await pruneRuns(settings, { root, now: new Date("2027-01-01T00:00:00.000Z"), verdictsArchive: join(root, "_verdicts") });
      expect(summary.errors).toEqual([]);
      expect(summary.deletedRuns).toEqual(["20260101-000000-bbbb"]);
      expect(existsSync(join(root, "20260101-000000-aaaa", "context.json"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("renderApproved (stage 06 only, one at a time)", () => {
  let root = "";
  const id = "20261102-120000-ab12";
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "review-render-"));
    await mkdir(join(root, id), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const make = (over: Partial<RunContext>): Promise<void> => saveRunContext({ runId: id, runDir: join(root, id), createdAt: "2026-11-02T12:00:00.000Z", script: SCRIPT, ...over });
  const fakeRender = (ctx: RunContext): Promise<RunContext> => Promise.resolve({ ...ctx, render: { videoPath: "/final.mp4", durationSeconds: 60, width: 1080, height: 1920 } });

  it("refuses until approved, runs 06 once after, and records the state", async () => {
    await make({ review: { status: "awaiting", at: "x" } });
    const execute = vi.fn(fakeRender);
    await expect(renderApproved(id, { root, execute })).rejects.toMatchObject({ message: expect.stringMatching(/Aprove a revisão/) });
    expect(execute).not.toHaveBeenCalled();
    await approveReview(id, root);
    const done = await renderApproved(id, { root, execute });
    expect(done.render).toBeTruthy();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await readRenderState(join(root, id))).toMatchObject({ state: "ok" });
  });

  it("a second start while one is running fails fast; a failed render is recorded without secrets", async () => {
    await make({ review: { status: "approved", at: "x", approvedAt: "y" } });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = renderApproved(id, { root, execute: async (c) => (await gate, fakeRender(c)) });
    await vi.waitFor(async () => expect(await readRenderState(join(root, id))).toMatchObject({ state: "running" }));
    await expect(renderApproved(id, { root, execute: fakeRender })).rejects.toMatchObject({ message: expect.stringMatching(/Já há um render/) });
    release();
    await first;
    await writeFile(join(root, id, "context.json"), JSON.stringify({ runId: id, runDir: join(root, id), createdAt: "x", review: { status: "approved", at: "x" } }));
    await expect(renderApproved(id, { root, execute: async () => { throw new Error("falhou for url: https://x.example/api?key=AIzaFAKEfakefakefakefakefakefakefake000"); } })).rejects.toThrow();
    const state = await readRenderState(join(root, id));
    expect(state).toMatchObject({ state: "failed" });
    expect(state?.message).not.toMatch(/AIzaFAKE/);
  });

  it("refuses an already rendered or rejected run", async () => {
    await make({ review: { status: "approved", at: "x" }, render: { videoPath: "/v.mp4", durationSeconds: 1, width: 1, height: 1 } });
    await expect(renderApproved(id, { root, execute: fakeRender })).rejects.toMatchObject({ message: expect.stringMatching(/já foi renderizado/) });
    await make({ review: { status: "approved", at: "x" }, rejection: { stage: "06-renderVideo", reason: "x" } });
    await expect(renderApproved(id, { root, execute: fakeRender })).rejects.toBeInstanceOf(ReviewError);
  });
});
