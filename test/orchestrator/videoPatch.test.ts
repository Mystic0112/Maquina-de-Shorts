// Contrato do projeto do vídeo + patches: esquema, limites e as propriedades (desfazer devolve igual, inválido não altera).
import { describe, expect, it } from "vitest";
import { VideoProjectSchema, buildVideoProject, projectFlags, projectProblems, toRunRelative, type ProjectMedia, type VideoProject } from "../../src/shared/videoProject.js";
import { PatchError, VideoPatchSchema, applyPatch, invertPatch, patchFlags, validatePatch, type VideoPatch } from "../../src/shared/videoPatch.js";
import { fixtureContext } from "./videoProjectFixture.js";

const RUN_DIR = "/work/render_output/r1";
const alt = (name: string, over: Partial<ProjectMedia> = {}): ProjectMedia => ({
  origin: "run", path: `footage/norm/${name}`, kind: "image", durationSeconds: 0, width: 1080, height: 1920,
  source: "pexels", sourceUrl: `https://pexels.example/${name}`, creator: "Fulano", license: "Pexels License", ...over,
});
const candidates = [alt("alt1.jpg"), alt("alt2.jpg"), alt("alt3.mp4", { kind: "video", durationSeconds: 6 })];
const base = (): VideoProject => buildVideoProject(fixtureContext(RUN_DIR), { candidates });

const ownerRef = (over: Record<string, unknown> = {}) =>
  ({ origin: "owner", path: "owner_media/foto.jpg", kind: "image", durationSeconds: 0, width: 1080, height: 1920, license: "minha", ...over }) as const;

describe("buildVideoProject", () => {
  it("aceita um contexto real e produz um projeto válido (versão 1)", () => {
    const project = base();
    expect(VideoProjectSchema.safeParse(project).success).toBe(true);
    expect(projectProblems(project)).toEqual([]);
    expect(project.version).toBe(1);
    expect(project.scenes).toHaveLength(4);
    expect(project.scenes[0]!.clips.map((c) => c.beatIndex)).toEqual([0, 1]);
    expect(project.scenes[0]!.startMs).toBe(0);
    expect(project.scenes[3]!.endMs).toBe(project.durationMs);
    expect(project.candidates.map((c) => c.path)).toContain("footage/norm/alt3.mp4");
    expect(project.edits?.cues).toHaveLength(1);
    expect(JSON.parse(JSON.stringify(project))).toEqual(project); // serializável
  });

  it("caminhos viram relativos ao run, mesmo de outra pasta ou com barras do Windows", () => {
    expect(toRunRelative("/a/render_output/r1", "r1", "/a/render_output/r1/footage/norm/x.jpg")).toBe("footage/norm/x.jpg");
    expect(toRunRelative("/novo/r1", "r1", "C:\\Users\\Teste\\render_output\\r1\\footage\\norm\\x.jpg")).toBe("footage/norm/x.jpg");
    expect(toRunRelative("/novo/r1", "r1", "/outro/lugar/footage/x.jpg")).toBe("footage/x.jpg");
    expect(toRunRelative("/novo/r1", "r1", "/solto/x.jpg")).toBe("footage/x.jpg");
  });

  it("recusa contexto sem narração ou legendas, e o formato terminal", () => {
    const ctx = fixtureContext(RUN_DIR);
    expect(() => buildVideoProject({ ...ctx, narration: undefined })).toThrow(/narração/);
    expect(() => buildVideoProject({ ...ctx, terminal: { scenes: [] } })).toThrow(/terminal/);
  });

  it("marca needsVoice e needsFactCheck conforme o que mudou", () => {
    const p = base();
    expect(projectFlags(p)).toEqual({ needsVoice: false, needsFactCheck: false, changedScenes: [] });
    const narrated = applyPatch(p, { op: "setSceneNarration", sceneIndex: 1, text: "Ele gira devagar." });
    expect(projectFlags(narrated)).toEqual({ needsVoice: true, needsFactCheck: true, changedScenes: [1] });
    const overlay = applyPatch(p, { op: "setOverlayText", text: "OUTRO TEXTO" });
    expect(projectFlags(overlay)).toEqual({ needsVoice: false, needsFactCheck: true, changedScenes: [] });
    const caption = applyPatch(p, { op: "setCaptionText", cueId: "q0", text: "texto novo" });
    expect(projectFlags(caption).needsFactCheck).toBe(false);
    expect(patchFlags({ op: "setSceneNarration", sceneIndex: 0, text: "x" })).toEqual({ needsVoice: true, needsFactCheck: true });
    expect(patchFlags({ op: "removeEditCue", cueId: "e0" })).toEqual({ needsVoice: false, needsFactCheck: false });
  });
});

describe("validatePatch: limites", () => {
  const p = base();
  const bad = (patch: unknown, re: RegExp): void => {
    const problems = validatePatch(p, patch);
    expect(problems.length, JSON.stringify(patch)).toBeGreaterThan(0);
    expect(problems.join(" | ")).toMatch(re);
  };

  it("cena, clipe e legenda inexistentes", () => {
    bad({ op: "removeSceneClip", sceneIndex: 9, clipId: "s0c0" }, /cena 9/);
    bad({ op: "removeSceneClip", sceneIndex: 0, clipId: "nope" }, /nope/);
    bad({ op: "setCaptionText", cueId: "zz", text: "oi" }, /zz/);
    bad({ op: "removeEditCue", cueId: "zz" }, /zz/);
  });

  it("tempo negativo, fora da narração, sobreposição e cena minúscula", () => {
    bad({ op: "setSceneTiming", sceneIndex: 1, startMs: -5 }, /startMs/);
    bad({ op: "setSceneTiming", sceneIndex: 0, startMs: 1000 }, /sceneIndex/); // a cena 0 começa sempre em 0
    bad({ op: "setSceneTiming", sceneIndex: 1, startMs: p.durationMs + 1 }, /menos de|duração/);
    bad({ op: "setSceneTiming", sceneIndex: 1, startMs: p.scenes[2]!.endMs }, /menos de/); // atropelaria a cena 1 e a 2
    bad({ op: "setSceneTiming", sceneIndex: 1, startMs: 100 }, /cena 0 ficaria/);
    bad({ op: "setSceneTiming", sceneIndex: 2, startMs: 1.5 }, /startMs/);
  });

  it("mover a fronteira mantém as cenas encostadas e dentro da narração", () => {
    const at = p.scenes[1]!.startMs + 700;
    const next = applyPatch(p, { op: "setSceneTiming", sceneIndex: 1, startMs: at });
    expect(next.scenes[0]!.endMs).toBe(at);
    expect(next.scenes[1]!.startMs).toBe(at);
    expect(projectProblems(next)).toEqual([]);
  });

  it("caminho fora do run, absoluto, com .. ou com barra invertida", () => {
    for (const path of ["../fora.jpg", "/etc/x.jpg", "C:/x.jpg", "footage\\x.jpg", "a//b.jpg", "owner_media/../x.jpg", ""]) {
      bad({ op: "replaceSceneClip", sceneIndex: 1, clipId: "s1c0", newClipId: "n1", media: { origin: "run", path } }, /caminho|candidato|relativo/);
      bad({ op: "replaceSceneClip", sceneIndex: 1, clipId: "s1c0", newClipId: "n1", media: ownerRef({ path }) }, /caminho|relativo|owner_media/);
    }
  });

  it("mídia do run que não é candidato do run (nem arquivo de outro lugar) não entra", () => {
    bad({ op: "replaceSceneClip", sceneIndex: 1, clipId: "s1c0", newClipId: "n1", media: { origin: "run", path: "footage/norm/inventada.jpg" } }, /candidato do run/);
    bad({ op: "replaceSceneClip", sceneIndex: 1, clipId: "s1c0", newClipId: "n1", media: { origin: "run", path: "owner_media/foto.jpg" } }, /candidato do run/);
  });

  it("o patch não pode trazer campos de crédito/aprovação para mídia do run", () => {
    bad({ op: "replaceSceneClip", sceneIndex: 1, clipId: "s1c0", newClipId: "n1", media: { origin: "run", path: "footage/norm/alt1.jpg", license: "CC0", ownerApproved: true } }, /patch|media|chave/i);
    bad({ op: "replaceSceneClip", sceneIndex: 1, clipId: "s1c0", newClipId: "n1", ownerApproved: true, media: { origin: "run", path: "footage/norm/alt1.jpg" } }, /patch|chave|unrecognized/i);
  });

  it("tipo de mídia errado (extensão que não combina com o tipo) e arquivo do dono sem licença", () => {
    bad({ op: "replaceSceneClip", sceneIndex: 1, clipId: "s1c0", newClipId: "n1", media: ownerRef({ kind: "video", durationSeconds: 3 }) }, /extensão/);
    bad({ op: "replaceSceneClip", sceneIndex: 1, clipId: "s1c0", newClipId: "n1", media: ownerRef({ path: "owner_media/x.exe" }) }, /extensão/);
    bad({ op: "replaceSceneClip", sceneIndex: 1, clipId: "s1c0", newClipId: "n1", media: ownerRef({ license: undefined }) }, /license/);
    bad({ op: "replaceSceneClip", sceneIndex: 1, clipId: "s1c0", newClipId: "n1", media: ownerRef({ license: "CC BY-SA" }) }, /license/);
    bad({ op: "replaceSceneClip", sceneIndex: 1, clipId: "s1c0", newClipId: "n1", media: ownerRef({ path: "footage/norm/foto.jpg" }) }, /owner_media/);
  });

  it("CC BY exige autor de verdade e link", () => {
    const cc = (over: Record<string, unknown>) => ({ op: "replaceSceneClip", sceneIndex: 1, clipId: "s1c0", newClipId: "n1", media: ownerRef({ license: "CC BY", ...over }) });
    bad(cc({}), /autor/);
    bad(cc({ creator: "Maria" }), /link/);
    bad(cc({ creator: "desconhecido", sourceUrl: "https://x.example/f" }), /autor/);
    bad(cc({ creator: "https://x.example/maria", sourceUrl: "https://x.example/f" }), /autor/);
    bad(cc({ creator: "Maria", sourceUrl: "javascript:alert(1)" }), /link/);
    expect(validatePatch(p, cc({ creator: "Maria", sourceUrl: "https://x.example/f" }))).toEqual([]);
  });

  it("licença 'minha' e CC0 entram sem autor e saem com os campos de crédito preenchidos", () => {
    const own = applyPatch(p, { op: "replaceSceneClip", sceneIndex: 1, clipId: "s1c0", newClipId: "n1", media: ownerRef() });
    const m = own.scenes[1]!.clips[0]!.media;
    expect(m).toMatchObject({ origin: "owner", ownerLicense: "minha", license: "Própria", source: "Arquivo próprio do canal" });
    const cc0 = applyPatch(p, { op: "replaceSceneClip", sceneIndex: 1, clipId: "s1c0", newClipId: "n1", media: ownerRef({ license: "CC0" }) });
    expect(cc0.scenes[1]!.clips[0]!.media.license).toBe("CC0");
  });

  it("textos vazios ou enormes e caracteres de controle", () => {
    bad({ op: "setSceneNarration", sceneIndex: 1, text: "   " }, /vazio/);
    bad({ op: "setSceneNarration", sceneIndex: 1, text: "a".repeat(1300) }, /mais de/);
    bad({ op: "setSceneNarration", sceneIndex: 1, text: "a".repeat(6000) }, /text/);
    bad({ op: "setSceneNarration", sceneIndex: 1, text: "ok\u0000ok" }, /controle/);
    bad({ op: "setCaptionText", cueId: "q0", text: "" }, /vazia/);
    bad({ op: "setCaptionText", cueId: "q0", text: "x".repeat(81) }, /mais de/);
    bad({ op: "setOverlayText", text: "  " }, /vazio/);
    bad({ op: "setOverlayText", text: "x".repeat(81) }, /mais de/);
  });

  it("ids duplicados", () => {
    bad({ op: "replaceSceneClip", sceneIndex: 1, clipId: "s1c0", newClipId: "s2c0", media: { origin: "run", path: "footage/norm/alt1.jpg" } }, /já existe/);
    bad({ op: "insertSceneClip", sceneIndex: 1, index: 0, clipId: "s2c0", media: { origin: "run", path: "footage/norm/alt1.jpg" } }, /já existe/);
    bad({ op: "addEditCue", cue: { id: "e0", atMs: 20000, assetId: "boom", kind: "sticker", placement: "top", durationMs: 2000, intensity: "normal", why: "" } }, /já existe/);
  });

  it("reordenar exige a mesma lista de clipes", () => {
    bad({ op: "reorderSceneClips", sceneIndex: 0, order: ["s0c0"] }, /exatamente/);
    bad({ op: "reorderSceneClips", sceneIndex: 0, order: ["s0c0", "s0c0"] }, /exatamente/);
    bad({ op: "reorderSceneClips", sceneIndex: 0, order: ["s0c0", "x"] }, /exatamente/);
    expect(applyPatch(p, { op: "reorderSceneClips", sceneIndex: 0, order: ["s0c1", "s0c0"] }).scenes[0]!.clips.map((c) => c.id)).toEqual(["s0c1", "s0c0"]);
  });

  it("não deixa o vídeo sem nenhuma mídia", () => {
    let q = p;
    const ids = q.scenes.flatMap((s) => s.clips.map((c) => [s.index, c.id] as const));
    for (const [sceneIndex, clipId] of ids.slice(0, -1)) q = applyPatch(q, { op: "removeSceneClip", sceneIndex, clipId });
    const [lastScene, lastId] = ids[ids.length - 1]!;
    expect(validatePatch(q, { op: "removeSceneClip", sceneIndex: lastScene, clipId: lastId }).join()).toMatch(/pelo menos uma mídia/);
  });

  it("efeitos: asset do plano, tipo, janelas do gancho/final, espaçamento e este run sem plano", () => {
    const cue = (over: Record<string, unknown>) => ({ op: "addEditCue", cue: { id: "n1", atMs: 12000, assetId: "boom", kind: "sticker", placement: "top", durationMs: 2000, intensity: "normal", why: "x", ...over } });
    expect(validatePatch(p, cue({}))).toEqual([]);
    bad(cue({ assetId: "nao-existe" }), /não existe/);
    bad(cue({ kind: "sfx" }), /é sticker/);
    bad(cue({ atMs: 1000 }), /gancho/);
    bad(cue({ atMs: p.durationMs - 100 }), /final/);
    bad(cue({ atMs: 7000 }), /outro efeito/);
    bad(cue({ durationMs: 5000 }), /figurinha precisa durar/);
    bad(cue({ assetId: "pop", kind: "sfx", durationMs: 3000 }), /som com mais/);
    const noPlan = { ...p, edits: undefined };
    expect(validatePatch(noPlan, cue({})).join()).toMatch(/plano de edições/);
  });

  it("lixo no lugar do patch nunca lança", () => {
    for (const junk of [null, undefined, 42, "x", [], {}, { op: "nada" }, { op: "setSceneTiming" }]) {
      expect(validatePatch(p, junk).length).toBeGreaterThan(0);
      expect(() => applyPatch(p, junk)).toThrow(PatchError);
    }
  });

  it("legenda: texto novo recalcula as palavras dentro do intervalo da legenda", () => {
    const cue = p.captions.cues[1]!;
    const next = applyPatch(p, { op: "setCaptionText", cueId: cue.id, text: "  uma   frase bem  diferente aqui " });
    const edited = next.captions.cues[1]!;
    expect(edited.text).toBe("uma frase bem diferente aqui");
    expect(edited.words.map((w) => w.word)).toEqual(["uma", "frase", "bem", "diferente", "aqui"]);
    expect(edited.words[0]!.startMs).toBe(cue.startMs);
    expect(edited.words[4]!.endMs).toBe(cue.endMs);
    // mesma quantidade de palavras: mantém os tempos e a ênfase
    const same = applyPatch(p, { op: "setCaptionText", cueId: cue.id, text: cue.words.map((w) => w.word.toUpperCase()).join(" ") });
    expect(same.captions.cues[1]!.words.map((w) => [w.startMs, w.endMs])).toEqual(cue.words.map((w) => [w.startMs, w.endMs]));
  });
});

// ---------------------------------------------------------------------------------------- propriedades

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Patch aleatório: metade válido, metade com defeito de propósito. */
function randomPatch(p: VideoProject, r: () => number, n: number): unknown {
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const scene = pick(p.scenes);
  const clip = scene.clips.length ? pick(scene.clips) : undefined;
  const cue = pick(p.captions.cues);
  const media = r() < 0.5 ? { origin: "run", path: pick(p.candidates).path } : ownerRef({ path: `owner_media/f${n}.${r() < 0.5 ? "jpg" : "png"}`, license: pick(["minha", "CC0"]) });
  const kinds = [
    () => ({ op: "replaceSceneClip", sceneIndex: scene.index, clipId: clip?.id ?? "x", newClipId: `n${n}`, media }),
    () => ({ op: "insertSceneClip", sceneIndex: scene.index, index: Math.floor(r() * (scene.clips.length + 1)), clipId: `i${n}`, media, ...(r() < 0.3 ? { beatIndex: 0 } : {}) }),
    () => ({ op: "removeSceneClip", sceneIndex: scene.index, clipId: clip?.id ?? "x" }),
    () => ({ op: "reorderSceneClips", sceneIndex: scene.index, order: scene.clips.map((c) => c.id).reverse() }),
    () => ({ op: "setSceneTiming", sceneIndex: 1 + Math.floor(r() * 3), startMs: Math.floor(r() * p.durationMs) }),
    () => ({ op: "setSceneNarration", sceneIndex: scene.index, text: `Texto ${n} ${"mais ".repeat(Math.floor(r() * 5))}` }),
    () => ({ op: "setCaptionText", cueId: cue.id, text: Array.from({ length: 1 + Math.floor(r() * 4) }, (_, i) => `w${n}${i}`).join(" ") }),
    () => ({ op: "setOverlayText", text: r() < 0.3 ? null : `CAPA ${n}` }),
    () => ({ op: "addEditCue", cue: { id: `c${n}`, atMs: 2500 + Math.floor(r() * (p.durationMs - 4500)), assetId: "boom", kind: "sticker", placement: "top", durationMs: 1500, intensity: "normal", why: "t" } }),
    () => ({ op: "removeEditCue", cueId: p.edits?.cues[0]?.id ?? "x" }),
    // defeitos de propósito
    () => ({ op: "setSceneTiming", sceneIndex: 1, startMs: -1 - Math.floor(r() * 100) }),
    () => ({ op: "replaceSceneClip", sceneIndex: 99, clipId: "s0c0", newClipId: `n${n}`, media }),
    () => ({ op: "setSceneNarration", sceneIndex: 0, text: "" }),
    () => ({ op: "insertSceneClip", sceneIndex: 0, index: 0, clipId: "s0c0", media }),
  ];
  return pick(kinds)();
}

describe("propriedades (aleatórias, com semente)", () => {
  it("aplicar e depois desfazer devolve o projeto igual; patch inválido nunca altera nada", () => {
    let applied = 0;
    let rejected = 0;
    for (let seed = 1; seed <= 30; seed++) {
      const r = rng(seed);
      let project = base();
      for (let n = 0; n < 40; n++) {
        const patch = randomPatch(project, r, seed * 100 + n);
        const before = JSON.stringify(project);
        const problems = validatePatch(project, patch);
        if (problems.length > 0) {
          rejected++;
          expect(() => applyPatch(project, patch)).toThrow(PatchError);
          expect(JSON.stringify(project), "entrada intacta").toBe(before);
          continue;
        }
        applied++;
        const parsed = VideoPatchSchema.parse(patch);
        const inverse = invertPatch(project, parsed);
        const next = applyPatch(project, patch);
        expect(JSON.stringify(project), "applyPatch não muta a entrada").toBe(before);
        expect(projectProblems(next)).toEqual([]);
        expect(VideoProjectSchema.safeParse(next).success).toBe(true);
        expect(validatePatch(next, inverse), `inverso de ${JSON.stringify(patch)}`).toEqual([]);
        expect(applyPatch(next, inverse), JSON.stringify(patch)).toEqual(project);
        project = next;
      }
    }
    expect(applied).toBeGreaterThan(200);
    expect(rejected).toBeGreaterThan(100);
  });

  it("desfazer toda a sequência na ordem inversa volta ao projeto original", () => {
    const r = rng(777);
    const original = base();
    let project = original;
    const undo: VideoPatch[] = [];
    for (let n = 0; n < 60; n++) {
      const patch = randomPatch(project, r, n);
      if (validatePatch(project, patch).length > 0) continue;
      undo.push(invertPatch(project, VideoPatchSchema.parse(patch)));
      project = applyPatch(project, patch);
    }
    expect(undo.length).toBeGreaterThan(10);
    for (const inverse of undo.reverse()) project = applyPatch(project, inverse);
    expect(project).toEqual(original);
  });
});
