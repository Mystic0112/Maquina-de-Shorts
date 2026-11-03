// As edições da revisão do dono chegam aos estágios 06, 07 e 08 sem mexer no context.json original.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { saveRunContext } from "../../src/orchestrator/lib/runContext.js";
import { applyEdit, effectiveContext, withOriginalContent } from "../../src/orchestrator/lib/videoProjectStore.js";
import { buildCredits } from "../../src/orchestrator/stages/07-generateMetadata.js";
import type { RunContext } from "../../src/orchestrator/types.js";
import { fixtureContext } from "./videoProjectFixture.js";

let runDir: string;
let ctx: RunContext;
const probe = async () => ({ durationSeconds: 5, width: 1080, height: 1920 });
const verdict = (name: string) =>
  JSON.stringify({ clipPath: `footage/norm/${name}`, kind: "image", source: "pexels", sourceUrl: `https://pexels.example/${name}`, creator: "Fulano", license: "Pexels License", width: 1200, height: 800, verdict: { score: 7, matches: true, showsFace: false }, penalized: false });

beforeEach(async () => {
  runDir = await mkdtemp(join(tmpdir(), "edited-stages-"));
  ctx = { ...fixtureContext(runDir), runDir };
  await mkdir(join(runDir, "footage", "norm"), { recursive: true });
  for (const c of ctx.footage!) await writeFile(c.path, "x");
  await writeFile(join(runDir, "footage", "norm", "alt1.jpg"), "x");
  await writeFile(join(runDir, "footage_verdicts.jsonl"), `${verdict("alt1.jpg")}\n`);
  await saveRunContext(ctx);
});
afterEach(async () => {
  await rm(runDir, { recursive: true, force: true });
});

const swapScene3 = { op: "replaceSceneClip", sceneIndex: 3, clipId: "s3c0", newClipId: "n3", media: { origin: "run", path: "footage/norm/alt1.jpg" } };

describe("effectiveContext (what stages 06, 07 and 08 read)", () => {
  it("without edits it is the very same context and nothing blocks", async () => {
    const out = await effectiveContext(ctx);
    expect(out.ctx).toBe(ctx);
    expect(out.problems).toEqual([]);
  });

  it("with edits it is the derived context, and the credits follow the images the video really used", async () => {
    expect((await applyEdit(ctx, swapScene3, { probe })).ok).toBe(true);
    const out = await effectiveContext(ctx);
    expect(out.problems).toEqual([]);
    expect(out.ctx).not.toBe(ctx);
    expect(out.ctx.footage!.find((c) => c.sceneIndex === 3)).toMatchObject({ ownerApproved: true, sourceUrl: "https://pexels.example/alt1.jpg" });
    expect(buildCredits(out.ctx.footage!)).toContain("Fulano");
    expect(buildCredits(ctx.footage!)).not.toContain("alt1.jpg");
  });

  it("edits made for an older run state are refused as a blocker, never applied silently", async () => {
    expect((await applyEdit(ctx, swapScene3, { probe })).ok).toBe(true);
    const rerun = { ...ctx, script: { ...ctx.script!, hook: `${ctx.script!.hook} (de novo)` } }; // a stage ran again
    const out = await effectiveContext(rerun);
    expect(out.ctx).toBe(rerun);
    expect(out.problems.join(" ")).toMatch(/mudou depois das edições/);
  });
});

describe("withOriginalContent (what gets saved in context.json)", () => {
  it("puts the original script, footage, captions, quality, fact-check and edit plan back, keeping what the stage added", async () => {
    expect((await applyEdit(ctx, swapScene3, { probe })).ok).toBe(true);
    const { ctx: derived } = await effectiveContext(ctx);
    const stageOutput: RunContext = { ...derived, render: { videoPath: "x/final.mp4", durationSeconds: 40, width: 1080, height: 1920 } };
    const saved = withOriginalContent(stageOutput, ctx);
    expect(saved.render).toEqual(stageOutput.render);
    expect(saved.footage).toBe(ctx.footage);
    expect(saved.quality).toBe(ctx.quality);
    expect(saved.script).toBe(ctx.script);
    expect(saved.captions).toBe(ctx.captions);
    expect(saved.factCheck).toBe(ctx.factCheck);
    expect(saved.footage!.find((c) => c.sceneIndex === 3)!.ownerApproved).toBeUndefined();
  });
});
