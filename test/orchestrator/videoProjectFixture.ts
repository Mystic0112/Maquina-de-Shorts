// Contexto de fixture para os testes do projeto do vídeo (sem rede, sem Remotion): 4 cenas, legendas reais da 05,
// um clipe por cena (a cena 0 tem dois trechos), checagem de fatos e trava de imagens presas por hash.
import { buildCaptions, cueOptionsFor } from "../../src/orchestrator/stages/05-buildCaptions.js";
import { footageHash, scriptHash } from "../../src/orchestrator/lib/contentHash.js";
import type { FootageClip, RunContext, Script, WordTiming } from "../../src/orchestrator/types.js";

export function clip(runDir: string, scene: number, over: Partial<FootageClip> = {}): FootageClip {
  return {
    sceneIndex: scene,
    path: `${runDir}/footage/norm/s${scene}.jpg`,
    kind: "image",
    durationSeconds: 0,
    width: 1080,
    height: 1920,
    source: "wikimedia",
    sourceUrl: `https://commons.example/s${scene}`,
    creator: "Autora",
    license: "CC BY 4.0",
    licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
    relevanceScore: 8,
    relevanceMatches: true,
    ...over,
  };
}

export function fixtureContext(runDir = "/work/render_output/r1"): RunContext {
  const script: Script = {
    title: "O planeta onde o dia dura mais que o ano",
    hook: "Existe um planeta onde o dia dura mais que o ano.",
    scenes: [
      { narration: "Esse planeta é Vênus, o vizinho mais próximo da Terra.", footageQuery: "venus planet", beats: [{ phrase: "Esse planeta é Vênus", footageQuery: "venus planet" }, { phrase: "o vizinho mais próximo", footageQuery: "earth venus" }] },
      { narration: "Ele gira muito devagar em torno do próprio eixo.", footageQuery: "rotating planet" },
      { narration: "Por isso o Sol nasce no oeste e se põe no leste.", footageQuery: "sunrise" },
      { narration: "Mas a atmosfera é densa e cheia de ácido sulfúrico.", footageQuery: "clouds" },
    ],
    cta: "Siga para mais curiosidades.",
    language: "pt-BR",
    overlayText: "DIA MAIOR QUE O ANO",
  };
  const tokens = [script.hook, ...script.scenes.map((s) => s.narration), script.cta].join(" ").split(/\s+/);
  let t = 0;
  const words: WordTiming[] = tokens.map((word) => {
    const startMs = t;
    const endMs = t + 300;
    t = endMs + 100;
    return { word, startMs, endMs };
  });
  const durationMs = t + 200;
  const { captions } = buildCaptions(script, words, durationMs, cueOptionsFor(3));
  const footage: FootageClip[] = [
    clip(runDir, 0, { beatIndex: 0 }),
    clip(runDir, 0, { path: `${runDir}/footage/norm/s0b.jpg`, sourceUrl: "https://commons.example/s0b", beatIndex: 1 }),
    clip(runDir, 1),
    clip(runDir, 2),
    clip(runDir, 3, { relevanceScore: 3, relevanceMatches: false }),
  ];
  return {
    runId: "r1",
    runDir,
    createdAt: "2026-11-02T00:00:00.000Z",
    script,
    footage,
    narration: { audioPath: `${runDir}/narration.wav`, durationMs, words },
    captions,
    edits: {
      cues: [{ atMs: 6000, assetId: "boom", kind: "sticker", placement: "top", durationMs: 2000, intensity: "normal", why: "ênfase" }],
      assets: [
        { id: "boom", kind: "sticker", path: "/lib/boom.png", source: "lib", sourceUrl: "", license: "CC0", attributionRequired: false },
        { id: "pop", kind: "sfx", path: "/lib/pop.mp3", source: "lib", sourceUrl: "", license: "CC0", attributionRequired: false, durationMs: 800 },
      ],
      sfxVolume: 0.5,
    },
    factCheck: { verdict: "pass", rounds: 1, claimsChecked: 3, claims: [], corrections: [], sources: [], searchQueries: [], scriptHash: scriptHash(script) },
    quality: {
      passingScenes: 3,
      totalScenes: 4,
      passingRatio: 0.75,
      minPassingSceneRatio: 0.6,
      minScore: 6,
      verdict: "pass",
      contentHash: footageHash(script, footage),
    },
  };
}
