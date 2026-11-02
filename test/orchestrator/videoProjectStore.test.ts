// Persistência das edições + contexto derivado: o original não muda, a trava de qualidade e os créditos continuam valendo.
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { contentBindingProblems, footageHash } from "../../src/orchestrator/lib/contentHash.js";
import {
  EDITS_FILE,
  EditsStaleError,
  applyEdit,
  applyEditsToContext,
  baseHashOf,
  discardEdits,
  editedContextProblems,
  getEditState,
  loadCandidates,
  loadEdits,
  redoEdit,
  resolveEditedContext,
  undoEdit,
} from "../../src/orchestrator/lib/videoProjectStore.js";
import { buildCredits } from "../../src/orchestrator/stages/07-generateMetadata.js";
import { saveRunContext } from "../../src/orchestrator/lib/runContext.js";
import type { RunContext } from "../../src/orchestrator/types.js";
import { fixtureContext } from "./videoProjectFixture.js";

let runDir: string;
let ctx: RunContext;
const probe = async () => ({ durationSeconds: 5, width: 1080, height: 1920 });

const verdictLine = (name: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    clipPath: `footage/norm/${name}`, kind: "image", source: "pexels", sourceUrl: `https://pexels.example/${name}`, creator: "Fulano", license: "Pexels License",
    width: 1200, height: 800, verdict: { score: 7, matches: true, showsFace: false }, penalized: false, ...extra,
  });

async function touch(rel: string): Promise<void> {
  await mkdir(join(runDir, ...rel.split("/").slice(0, -1)), { recursive: true });
  await writeFile(join(runDir, ...rel.split("/")), "x");
}

beforeEach(async () => {
  runDir = await mkdtemp(join(tmpdir(), "vproj-"));
  ctx = fixtureContext(runDir);
  ctx = { ...ctx, runDir };
  for (const c of ctx.footage!) await touch(c.path.slice(runDir.length + 1));
  await touch("footage/norm/alt1.jpg");
  await touch("footage/norm/alt2.jpg");
  await writeFile(join(runDir, "footage_verdicts.jsonl"), `${verdictLine("alt1.jpg")}\n${verdictLine("alt2.jpg", { verdict: { score: 2, matches: false } })}\nlixo\n${verdictLine("faltando.jpg")}\n${verdictLine("../fora.jpg")}\n`);
  await saveRunContext(ctx);
});
afterEach(async () => {
  await rm(runDir, { recursive: true, force: true });
});

const replaceScene3 = (path = "footage/norm/alt1.jpg") => ({ op: "replaceSceneClip", sceneIndex: 3, clipId: "s3c0", newClipId: "n3", media: { origin: "run", path } });
const ownerOk = { origin: "owner", path: "owner_media/foto.jpg", kind: "image", durationSeconds: 0, width: 1080, height: 1920, license: "CC BY", creator: "Maria Silva", sourceUrl: "https://exemplo.org/foto" };

describe("candidatos do run", () => {
  it("só entra o que está no diário, existe dentro do run e é válido; vídeo precisa de duração", async () => {
    await touch("footage/norm/v.mp4");
    await writeFile(join(runDir, "footage_verdicts.jsonl"), `${verdictLine("alt1.jpg")}\n${verdictLine("v.mp4", { kind: "video" })}\n${verdictLine("faltando.jpg")}\n${verdictLine("../fora.jpg")}\n`);
    const found = await loadCandidates(ctx, probe);
    expect(found.map((c) => c.path).sort()).toEqual(["footage/norm/alt1.jpg", "footage/norm/v.mp4"]);
    expect(found.find((c) => c.kind === "video")?.durationSeconds).toBe(5);
    const failing = await loadCandidates(ctx, async () => { throw new Error("sem ffprobe"); });
    expect(failing.map((c) => c.path)).toEqual(["footage/norm/alt1.jpg"]);
  });

  it("link simbólico para fora do run não vira candidato", async () => {
    await writeFile(join(tmpdir(), "vproj-fora.jpg"), "x");
    await symlink(join(tmpdir(), "vproj-fora.jpg"), join(runDir, "footage", "norm", "link.jpg"));
    await writeFile(join(runDir, "footage_verdicts.jsonl"), `${verdictLine("link.jpg")}\n`);
    expect(await loadCandidates(ctx, probe)).toEqual([]);
    await rm(join(tmpdir(), "vproj-fora.jpg"), { force: true });
  });
});

describe("edições e contexto derivado", () => {
  it("sem edições o contexto é o mesmo objeto; editar nunca toca o context.json", async () => {
    expect(await resolveEditedContext(ctx)).toBe(ctx);
    const original = await readFile(join(runDir, "context.json"), "utf8");
    const out = await applyEdit(ctx, replaceScene3(), { probe });
    expect(out.ok).toBe(true);
    expect(await readFile(join(runDir, "context.json"), "utf8")).toBe(original);
    expect(existsSync(join(runDir, EDITS_FILE))).toBe(true);
  });

  it("o arquivo de edições não guarda caminho absoluto do computador", async () => {
    await applyEdit(ctx, replaceScene3(), { probe });
    const text = await readFile(join(runDir, EDITS_FILE), "utf8");
    expect(text).not.toContain(runDir);
    expect(text).not.toMatch(/\/home\/|C:\\\\Users/);
  });

  it("troca por candidato do run: clipe aprovado pelo dono, hash recalculado, 4/4 cenas e nada bloqueia", async () => {
    expect((await applyEdit(ctx, replaceScene3(), { probe })).ok).toBe(true);
    const derived = await resolveEditedContext(ctx);
    const swapped = derived.footage!.find((c) => c.sceneIndex === 3)!;
    expect(swapped).toMatchObject({ ownerApproved: true, license: "Pexels License", sourceUrl: "https://pexels.example/alt1.jpg" });
    expect(swapped.relevanceMatches).toBeUndefined(); // a nota do revisor nunca é herdada
    expect(swapped.path).toBe(join(runDir, "footage", "norm", "alt1.jpg"));
    // os clipes que não mudaram são EXATAMENTE os originais (com a nota do revisor)
    expect(derived.footage!.find((c) => c.sceneIndex === 2)).toBe(ctx.footage!.find((c) => c.sceneIndex === 2));
    expect(derived.quality).toMatchObject({ verdict: "pass", passingScenes: 4, passingRatio: 1, contentHash: footageHash(derived.script!, derived.footage!) });
    expect(derived.quality!.contentHash).not.toBe(ctx.quality!.contentHash);
    expect(contentBindingProblems(derived, { requireHashes: false })).toEqual([]);
    expect(contentBindingProblems(derived, { requireHashes: true })).toEqual([]);
    expect(editedContextProblems(derived)).toEqual([]);
    expect(derived.factCheck).toBe(ctx.factCheck);
    // o original não foi tocado em memória
    expect(ctx.footage!.find((c) => c.sceneIndex === 3)!.ownerApproved).toBeUndefined();
    expect(ctx.quality!.passingScenes).toBe(3);
  });

  it("sem aprovação do dono a mesma troca não existe: ownerApproved é a única porta", async () => {
    // um clipe qualquer que o dono NÃO escolheu nunca ganha o campo
    expect(ctx.footage!.every((c) => c.ownerApproved === undefined)).toBe(true);
    await applyEdit(ctx, { op: "setCaptionText", cueId: "q0", text: "novo texto" }, { probe });
    const derived = await resolveEditedContext(ctx);
    expect(derived.footage!.some((c) => c.ownerApproved)).toBe(false);
    expect(derived.quality!.passingScenes).toBe(3);
  });

  it("arquivo do dono: sem licença não entra; com CC BY sai nos créditos com autor, link e '(recortado e editado)'", async () => {
    await touch("owner_media/foto.jpg");
    const noLicense = await applyEdit(ctx, { ...replaceScene3(), media: { ...ownerOk, license: undefined } }, { probe });
    expect(noLicense.ok).toBe(false);
    const noAuthor = await applyEdit(ctx, { ...replaceScene3(), media: { ...ownerOk, creator: undefined } }, { probe });
    expect(noAuthor).toMatchObject({ ok: false });
    expect((await loadEdits(runDir))).toBeUndefined(); // nada gravado

    expect((await applyEdit(ctx, { ...replaceScene3(), media: ownerOk }, { probe })).ok).toBe(true);
    const derived = await resolveEditedContext(ctx);
    const credits = buildCredits(derived.footage!);
    expect(credits).toContain("Maria Silva");
    expect(credits).toContain("https://exemplo.org/foto");
    expect(credits).toContain("(recortado e editado)");
    expect(derived.footage!.find((c) => c.sceneIndex === 3)).toMatchObject({ ownerApproved: true, license: "CC BY" });
    expect(editedContextProblems(derived)).toEqual([]);
  });

  it("arquivo do dono 'minha' entra sem autor; o arquivo precisa existir dentro do run", async () => {
    const own = { ...ownerOk, license: "minha", creator: undefined, sourceUrl: undefined };
    const missing = await applyEdit(ctx, { ...replaceScene3(), media: own }, { probe });
    expect(missing).toMatchObject({ ok: false });
    expect((missing as { problems: string[] }).problems.join()).toMatch(/não existe/);
    await touch("owner_media/foto.jpg");
    expect((await applyEdit(ctx, { ...replaceScene3(), media: own }, { probe })).ok).toBe(true);
    expect(buildCredits((await resolveEditedContext(ctx)).footage!)).toContain("Arquivo próprio do canal");
  });

  it("a regra dos 60% continua valendo: tirar a nota do revisor ou o clipe de cenas derruba a trava", async () => {
    // narração das cenas 0 e 1 muda: as notas dessas cenas não valem mais (só 1 cena aprovada de 4, precisa de 3)
    await applyEdit(ctx, { op: "setSceneNarration", sceneIndex: 0, text: "Texto novo da cena zero." }, { probe });
    await applyEdit(ctx, { op: "setSceneNarration", sceneIndex: 1, text: "Texto novo da cena um." }, { probe });
    let derived = await resolveEditedContext(ctx);
    expect(derived.quality).toMatchObject({ verdict: "fail", passingScenes: 1 });
    expect(editedContextProblems(derived).join()).toMatch(/trava de qualidade/);
    // o dono aprova imagens nessas cenas: 3 de 4 voltam a valer
    await touch("owner_media/foto.jpg");
    await applyEdit(ctx, { op: "replaceSceneClip", sceneIndex: 1, clipId: "s1c0", newClipId: "n1", media: { ...ownerOk, license: "CC0", creator: undefined, sourceUrl: undefined } }, { probe });
    await applyEdit(ctx, { op: "replaceSceneClip", sceneIndex: 0, clipId: "s0c0", newClipId: "n0", media: { ...ownerOk, license: "CC0", creator: undefined, sourceUrl: undefined } }, { probe });
    derived = await resolveEditedContext(ctx);
    expect(derived.quality).toMatchObject({ verdict: "pass", passingScenes: 3 });
  });

  it("remover o clipe de uma cena aprovada reduz a contagem", async () => {
    await applyEdit(ctx, { op: "removeSceneClip", sceneIndex: 2, clipId: "s2c0" }, { probe });
    await applyEdit(ctx, { op: "removeSceneClip", sceneIndex: 1, clipId: "s1c0" }, { probe });
    const derived = await resolveEditedContext(ctx);
    expect(derived.quality).toMatchObject({ verdict: "fail", passingScenes: 1 });
  });

  it("texto NARRADO ou de capa invalida a checagem de fatos (o 06 recusa); só legenda não", async () => {
    await applyEdit(ctx, { op: "setCaptionText", cueId: "q2", text: "só legenda" }, { probe });
    let derived = await resolveEditedContext(ctx);
    expect(contentBindingProblems(derived, { requireHashes: false })).toEqual([]);
    expect(derived.captions!.cues[2]!.text).toBe("só legenda");

    await applyEdit(ctx, { op: "setSceneNarration", sceneIndex: 2, text: "Narração nova e diferente." }, { probe });
    derived = await resolveEditedContext(ctx);
    expect(derived.script!.scenes[2]!.narration).toBe("Narração nova e diferente.");
    expect(derived.narration).toBe(ctx.narration); // o áudio é o antigo
    expect(contentBindingProblems(derived, { requireHashes: false }).join()).toMatch(/fact-check verdict was computed for a different script/);
    expect(contentBindingProblems(derived, { requireHashes: true }).join()).toMatch(/fact-check/);

    await undoEdit(ctx, { probe });
    derived = await resolveEditedContext(ctx);
    expect(contentBindingProblems(derived, { requireHashes: false })).toEqual([]);

    await applyEdit(ctx, { op: "setOverlayText", text: "OUTRA CAPA" }, { probe });
    derived = await resolveEditedContext(ctx);
    expect(derived.script!.overlayText).toBe("OUTRA CAPA");
    expect(contentBindingProblems(derived, { requireHashes: false }).join()).toMatch(/fact-check/);
  });

  it("checagem de fatos antiga sem hash (run legado) também fica presa ao roteiro antigo", async () => {
    const legacy: RunContext = { ...ctx, factCheck: { ...ctx.factCheck!, scriptHash: undefined } };
    await applyEdit(legacy, { op: "setSceneNarration", sceneIndex: 2, text: "Narração nova e diferente." }, { probe });
    const derived = await resolveEditedContext(legacy);
    expect(contentBindingProblems(derived, { requireHashes: false }).join()).toMatch(/fact-check/);
  });

  it("legenda, fronteira de cena e efeitos chegam ao contexto derivado", async () => {
    const start = ctx.captions!.scenes[1]!.startMs + 600;
    await applyEdit(ctx, { op: "setSceneTiming", sceneIndex: 1, startMs: start }, { probe });
    await applyEdit(ctx, { op: "addEditCue", cue: { id: "novo", atMs: 14000, assetId: "pop", kind: "sfx", placement: "corner", durationMs: 800, intensity: "sutil", why: "teste" } }, { probe });
    await applyEdit(ctx, { op: "removeEditCue", cueId: "e0" }, { probe });
    const derived = await resolveEditedContext(ctx);
    expect(derived.captions!.scenes[0]!.endMs).toBe(start);
    expect(derived.captions!.scenes[1]!.startMs).toBe(start);
    expect(derived.edits!.cues.map((c) => c.assetId)).toEqual(["pop"]);
    expect(derived.edits!.assets).toBe(ctx.edits!.assets); // assets (caminhos) vêm do original
  });

  it("desfazer, refazer e descartar", async () => {
    await applyEdit(ctx, replaceScene3(), { probe });
    await applyEdit(ctx, { op: "setOverlayText", text: "NOVA" }, { probe });
    let state = await getEditState(ctx, { probe });
    expect(state).toMatchObject({ canUndo: true, canRedo: false });
    expect(state.flags.needsFactCheck).toBe(true);

    const undone = await undoEdit(ctx, { probe });
    expect(undone).toMatchObject({ ok: true, canRedo: true });
    expect((await resolveEditedContext(ctx)).script).toBe(ctx.script);
    expect((await redoEdit(ctx, { probe })).ok).toBe(true);
    expect((await resolveEditedContext(ctx)).script!.overlayText).toBe("NOVA");

    await undoEdit(ctx, { probe });
    await applyEdit(ctx, { op: "setCaptionText", cueId: "q0", text: "outra" }, { probe }); // edição nova limpa o refazer
    expect(await redoEdit(ctx, { probe })).toMatchObject({ ok: false });

    await discardEdits(runDir);
    expect(existsSync(join(runDir, EDITS_FILE))).toBe(false);
    expect(await resolveEditedContext(ctx)).toBe(ctx);
    expect(await undoEdit(ctx, { probe })).toMatchObject({ ok: false });
  });

  it("patch inválido não grava nada", async () => {
    const bad = await applyEdit(ctx, { op: "setSceneTiming", sceneIndex: 1, startMs: -1 }, { probe });
    expect(bad.ok).toBe(false);
    expect(existsSync(join(runDir, EDITS_FILE))).toBe(false);
    await applyEdit(ctx, replaceScene3(), { probe });
    const before = await readFile(join(runDir, EDITS_FILE), "utf8");
    expect((await applyEdit(ctx, replaceScene3("footage/norm/nao-candidato.jpg"), { probe })).ok).toBe(false);
    expect(await readFile(join(runDir, EDITS_FILE), "utf8")).toBe(before);
  });

  it("gravações simultâneas não se misturam: todas entram, na ordem em que pegaram a trava", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => applyEdit(ctx, { op: "setCaptionText", cueId: `q${i}`, text: `texto ${i}` }, { probe })));
    expect(results.every((r) => r.ok)).toBe(true);
    const edits = (await loadEdits(runDir))!;
    expect(edits.applied).toHaveLength(8);
    const derived = await resolveEditedContext(ctx);
    for (let i = 0; i < 8; i++) expect(derived.captions!.cues[i]!.text).toBe(`texto ${i}`);
  });

  it("contexto-base mudou (um estágio rodou de novo): edições velhas são recusadas", async () => {
    await applyEdit(ctx, replaceScene3(), { probe });
    const edits = (await loadEdits(runDir))!;
    const rerun: RunContext = { ...ctx, script: { ...ctx.script!, title: "outro título" } };
    expect(() => applyEditsToContext(rerun, edits)).toThrow(EditsStaleError);
    expect((await applyEdit(rerun, replaceScene3("footage/norm/alt2.jpg"), { probe }))).toMatchObject({ ok: false });
    // mover a pasta do run (outro caminho absoluto) não deixa as edições velhas
    const moved: RunContext = { ...ctx, runDir: "/outro/lugar/r1", footage: ctx.footage!.map((c) => ({ ...c, path: c.path.replace(runDir, "/outro/lugar/r1") })) };
    expect(baseHashOf(moved)).toBe(baseHashOf(ctx));
  });
});
