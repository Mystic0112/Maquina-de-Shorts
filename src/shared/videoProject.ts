// Contrato único do "projeto do vídeo" editável (card ClickUp 86e3y08ra, decisões do dono de 2026-11-02).
//
// O vídeo é só DADOS: cenas, tempos, legendas, imagens. Editar = editar esses dados e refazer só o estágio 06
// (o render continua sendo do Remotion). Este arquivo é a VISÃO serializável do RunContext que o dono pode
// editar; as regras de edição ficam em videoPatch.ts (patches validados) e a persistência em
// src/orchestrator/lib/videoProjectStore.ts. Sem React, sem Node: o app nativo (Rust/Slint) e o painel
// leem/escrevem o mesmo JSON (`version: 1`).
//
// O QUE NÃO É EDITÁVEL AQUI (e por quê)
// - A NARRAÇÃO EM ÁUDIO: já foi sintetizada (estágio 04). Mudar o texto narrado de uma cena NÃO muda a voz,
//   só o texto do roteiro; o projeto marca `needsVoice` (ver projectFlags) até o estágio 04 rodar de novo.
// - Gancho, CTA, título, beats e consultas de busca: fazem parte do que a checagem de fatos aprovou.
// - Marca d'água e música: vêm da configuração (config/pipeline.config.json), não do RunContext.
// - Figurinhas/sons NOVOS da biblioteca: só os assets que o plano de edições (05b) já trouxe.
//
// DECISÕES DE SEGURANÇA (AGENTS.md regra 4: nada de enfraquecer as travas)
// 1. O context.json original nunca é alterado ao editar. As edições vivem em project.edits.json; o estágio 06
//    recebe um RunContext DERIVADO (applyEditsToContext) e o original segue como fonte da verdade.
// 2. Mídia trocada só pode vir (a) dos candidatos que o próprio run já baixou (`candidates`, do diário de
//    vereditos) ou (b) de um arquivo que o dono enviou para `owner_media/` do run, que SEMPRE declara licença:
//    "minha", "CC0" ou "CC BY" (esta com autor e link). Sem licença não entra: o bloco "Créditos das imagens"
//    do estágio 07 depende desses campos. Caminhos são relativos ao run e nunca saem dele.
// 3. Uma troca é decisão explícita do dono, não aprovação do revisor automático: o clipe derivado ganha
//    `ownerApproved: true` (campo que o revisor nunca preenche). O revisor só vale para o clipe IGUAL ao
//    original (mesma cena, trecho, arquivo e fonte); qualquer outro clipe é do dono, nunca herda nota.
// 4. O hash de conteúdo (lib/contentHash.ts) é recalculado sobre o roteiro+clipes derivados, e a regra dos
//    60% das cenas com imagem aprovada continua valendo, contando os clipes aprovados pelo dono.
// 5. A checagem de fatos NÃO é refeita: mudar o texto NARRADO de uma cena ou o texto de capa muda o hash do
//    roteiro, e o contexto derivado mantém o veredito antigo preso ao hash antigo, então o estágio 06 recusa
//    renderizar até a checagem rodar de novo (needsFactCheck). Texto só de LEGENDA exibida não invalida.
import { z } from "zod";
import type { EditAssetKind, FootageClip, RunContext } from "../orchestrator/types.js";

export const VIDEO_PROJECT_VERSION = 1;
/** Pasta (dentro do run) onde ficam os arquivos enviados pelo dono. */
export const OWNER_MEDIA_DIR = "owner_media";
export const OWNER_LICENSES = ["minha", "CC0", "CC BY"] as const;
export type OwnerLicense = (typeof OWNER_LICENSES)[number];
/** Menor cena que o dono pode criar mexendo na fronteira. */
export const MIN_SCENE_MS = 500;
export const MAX_NARRATION_CHARS = 1200;
export const MAX_CAPTION_CHARS = 80;
export const MAX_OVERLAY_CHARS = 80;
export const MAX_CLIPS_PER_SCENE = 6;
const MAX_MS = 15 * 60 * 1000;

// ------------------------------------------------------------------------------------ caminhos

const hasControlChars = (text: string): boolean => [...text].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);

/** Caminho relativo ao run, com "/", sem "..", sem unidade (C:), sem começar em "/": nunca sai da pasta do run. */
export function isSafeRelativePath(p: string): boolean {
  if (p.length === 0 || p.length > 300 || hasControlChars(p)) return false;
  if (p.startsWith("/") || p.includes("\\") || /^[a-zA-Z]:/.test(p)) return false;
  return p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

const IMAGE_EXT = new Set(["jpg", "jpeg", "png", "webp"]);
const VIDEO_EXT = new Set(["mp4", "webm", "mov", "m4v"]);
const extensionOf = (p: string): string => p.slice(p.lastIndexOf(".") + 1).toLowerCase();

/** O tipo declarado bate com a extensão do arquivo. */
export function kindMatchesExtension(kind: "video" | "image", p: string): boolean {
  return (kind === "image" ? IMAGE_EXT : VIDEO_EXT).has(extensionOf(p));
}

/** Caminho absoluto de um clipe do run como relativo ao run (aceita "\" e runs movidos de pasta). */
export function toRunRelative(runDir: string, runId: string, absolute: string): string {
  const n = absolute.replace(/\\/g, "/");
  const base = runDir.replace(/\\/g, "/").replace(/\/+$/, "");
  const marker = `/${runId}/`;
  const fromMarker = n.lastIndexOf(marker);
  const rel = n.startsWith(`${base}/`)
    ? n.slice(base.length + 1)
    : fromMarker >= 0
      ? n.slice(fromMarker + marker.length)
      : n.includes("/footage/")
        ? n.slice(n.lastIndexOf("/footage/") + 1)
        : `footage/${n.slice(n.lastIndexOf("/") + 1)}`;
  return isSafeRelativePath(rel) ? rel : `footage/${n.slice(n.lastIndexOf("/") + 1).replace(/[^\w.-]+/g, "_") || "clip"}`;
}

const PLACEHOLDER_AUTHORS = new Set(["", "unknown", "desconhecido", "autor desconhecido", "n/a", "none", "-", "null", "undefined"]);
const isHttpUrl = (text: string): boolean => /^https?:\/\/\S+$/i.test(text.trim());
/** Nome de autor de verdade: não vazio, não "desconhecido", não só um link. */
export function hasRealAuthor(creator: string): boolean {
  const name = creator.trim();
  return name.length >= 2 && !PLACEHOLDER_AUTHORS.has(name.toLowerCase()) && !/^(https?:\/\/|www\.)\S+$/i.test(name);
}

// ------------------------------------------------------------------------------------ esquemas

const ms = z.number().finite().min(0).max(MAX_MS);
const relPath = z.string().refine(isSafeRelativePath, "caminho precisa ser relativo à pasta do run, sem '..'");
const id = z.string().regex(/^[A-Za-z0-9_.-]{1,40}$/, "id: letras, números, _ . - (até 40)");

/** Uma mídia (imagem ou vídeo) que pode aparecer numa cena. Os campos de crédito alimentam o estágio 07. */
export const ProjectMediaSchema = z
  .object({
    origin: z.enum(["run", "owner"]),
    path: relPath,
    kind: z.enum(["video", "image"]),
    durationSeconds: z.number().finite().min(0).max(3600),
    width: z.number().finite().min(0).max(20000),
    height: z.number().finite().min(0).max(20000),
    source: z.string().max(200),
    sourceUrl: z.string().max(2000),
    creator: z.string().max(300),
    license: z.string().max(200),
    licenseUrl: z.string().max(2000).optional(),
    creatorUrl: z.string().max(2000).optional(),
    hasFace: z.boolean().optional(),
    /** Só origin "owner": a licença que o dono declarou (obrigatória). */
    ownerLicense: z.enum(OWNER_LICENSES).optional(),
    /** Só informativo (nota do revisor automático); a aprovação nunca vem daqui. */
    review: z.object({ score: z.number(), matches: z.boolean() }).optional(),
  })
  .superRefine((m, ctx) => {
    const add = (message: string): void => void ctx.addIssue({ code: "custom", message });
    const inOwnerDir = m.path.startsWith(`${OWNER_MEDIA_DIR}/`);
    if (m.origin === "owner") {
      if (!inOwnerDir) add(`arquivo do dono precisa estar em ${OWNER_MEDIA_DIR}/`);
      if (!m.ownerLicense) add("arquivo do dono precisa declarar a licença (minha, CC0 ou CC BY)");
      if (!kindMatchesExtension(m.kind, m.path)) add(`extensão não combina com o tipo ${m.kind}`);
      if (m.ownerLicense === "CC BY") {
        if (!hasRealAuthor(m.creator)) add("CC BY exige o nome do autor");
        if (!isHttpUrl(m.sourceUrl)) add("CC BY exige o link da obra (http/https)");
      }
    } else if (inOwnerDir || m.ownerLicense) {
      add("mídia do run não pode ficar em owner_media nem declarar licença do dono");
    }
    if (m.licenseUrl !== undefined && !isHttpUrl(m.licenseUrl)) add("licenseUrl precisa ser http/https");
    if (m.creatorUrl !== undefined && !isHttpUrl(m.creatorUrl)) add("creatorUrl precisa ser http/https");
    if (m.kind === "video" && m.durationSeconds <= 0) add("vídeo precisa de duração");
  });
export type ProjectMedia = z.infer<typeof ProjectMediaSchema>;

export const ProjectClipSchema = z.object({
  id,
  /** Trecho (beat) da cena para o qual a imagem foi buscada; ausente = cena inteira. */
  beatIndex: z.number().int().min(0).max(9).optional(),
  borrowedFromScene: z.number().int().min(0).optional(),
  media: ProjectMediaSchema,
});
export type ProjectClip = z.infer<typeof ProjectClipSchema>;

export const ProjectWordSchema = z.object({ word: z.string().max(80), startMs: ms, endMs: ms, emphasis: z.boolean().optional() });
export type ProjectWord = z.infer<typeof ProjectWordSchema>;

export const ProjectSceneSchema = z.object({
  index: z.number().int().min(0),
  /** Texto narrado (roteiro). Editar NÃO muda o áudio: ver needsVoice. */
  narration: z.string().max(MAX_NARRATION_CHARS),
  /** Texto de que o áudio foi feito (só leitura). */
  spokenNarration: z.string().max(MAX_NARRATION_CHARS),
  startMs: ms,
  endMs: ms,
  beats: z.array(z.object({ phrase: z.string(), footageQuery: z.string() })),
  clips: z.array(ProjectClipSchema).max(MAX_CLIPS_PER_SCENE),
});
export type ProjectScene = z.infer<typeof ProjectSceneSchema>;

export const ProjectCaptionCueSchema = z.object({ id, text: z.string().max(MAX_CAPTION_CHARS), startMs: ms, endMs: ms, words: z.array(ProjectWordSchema) });
export type ProjectCaptionCue = z.infer<typeof ProjectCaptionCueSchema>;

export const EDIT_KINDS = ["sticker", "lottie", "sfx", "image"] as const satisfies readonly EditAssetKind[];
export const ProjectEditCueSchema = z.object({
  id,
  atMs: ms,
  assetId: z.string().min(1).max(100),
  kind: z.enum(EDIT_KINDS),
  placement: z.enum(["top", "side-left", "side-right", "corner"]),
  durationMs: z.number().finite().positive().max(10_000),
  intensity: z.enum(["sutil", "normal", "forte"]),
  why: z.string().max(200),
});
export type ProjectEditCue = z.infer<typeof ProjectEditCueSchema>;

export const ProjectEditAssetSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(EDIT_KINDS),
  source: z.string(),
  license: z.string(),
  attributionRequired: z.boolean(),
  durationMs: z.number().optional(),
});

export const VideoProjectSchema = z.object({
  version: z.literal(VIDEO_PROJECT_VERSION),
  runId: z.string().min(1),
  /** Duração da narração (o vídeo = narração + cauda); as cenas cobrem exatamente [0, durationMs]. */
  durationMs: ms,
  title: z.string(),
  hook: z.string(),
  cta: z.string(),
  /** Texto de capa (checado como o título). `baseOverlayText` é o original, só leitura. */
  overlayText: z.string().max(MAX_OVERLAY_CHARS).optional(),
  baseOverlayText: z.string().optional(),
  scenes: z.array(ProjectSceneSchema).min(1),
  captions: z.object({ cues: z.array(ProjectCaptionCueSchema) }),
  edits: z.object({ cues: z.array(ProjectEditCueSchema), assets: z.array(ProjectEditAssetSchema), sfxVolume: z.number() }).optional(),
  /** Mídias que o dono pode escolher sem enviar arquivo: tudo que o próprio run já baixou. */
  candidates: z.array(ProjectMediaSchema),
});
export type VideoProject = z.infer<typeof VideoProjectSchema>;

// ------------------------------------------------------------------------------------ construção

/** Mídia do run a partir de um clipe do contexto (o caminho vira relativo ao run). */
export function mediaFromClip(clip: FootageClip, runDir: string, runId: string): ProjectMedia {
  return {
    origin: "run",
    path: toRunRelative(runDir, runId, clip.path),
    kind: clip.kind,
    durationSeconds: clip.durationSeconds,
    width: clip.width,
    height: clip.height,
    source: clip.source,
    sourceUrl: clip.sourceUrl,
    creator: clip.creator,
    license: clip.license,
    ...(clip.licenseUrl ? { licenseUrl: clip.licenseUrl } : {}),
    ...(clip.creatorUrl ? { creatorUrl: clip.creatorUrl } : {}),
    ...(clip.hasFace !== undefined ? { hasFace: clip.hasFace } : {}),
    ...(clip.relevanceScore !== undefined && clip.relevanceMatches !== undefined
      ? { review: { score: clip.relevanceScore, matches: clip.relevanceMatches } }
      : {}),
  };
}

const normalizeText = (t: string): string => t.trim().replace(/\s+/g, " ");

export interface BuildOptions {
  /** Outras mídias que o run já baixou (diário de vereditos); as dos clipes atuais entram sozinhas. */
  candidates?: readonly ProjectMedia[];
}

/**
 * Visão editável do contexto. Exige roteiro, narração e legendas (estágios 02, 04 e 05). Lança se o contexto
 * não der um projeto válido (cenas fora de ordem, etc.): o dono nunca edita sobre dados quebrados.
 */
export function buildVideoProject(ctx: RunContext, options: BuildOptions = {}): VideoProject {
  const { script, narration, captions } = ctx;
  if (ctx.terminal) throw new Error("o formato terminal (cartões animados) não é editável neste editor");
  if (!script || !narration || !captions || captions.scenes.length === 0) {
    throw new Error("projeto do vídeo precisa de roteiro, narração e legendas (estágios 02, 04 e 05)");
  }
  const footage = ctx.footage ?? [];
  const media = new Map<string, ProjectMedia>(); // por caminho: os clipes atuais primeiro, depois os outros candidatos
  for (const clip of footage) {
    const m = mediaFromClip(clip, ctx.runDir, ctx.runId);
    if (!media.has(m.path)) media.set(m.path, m);
  }
  for (const c of options.candidates ?? []) if (c.origin === "run" && !media.has(c.path)) media.set(c.path, c);
  const timings = new Map(captions.scenes.map((s) => [s.sceneIndex, s]));
  const scenes: ProjectScene[] = script.scenes.map((s, index) => {
    const t = timings.get(index);
    if (!t) throw new Error(`legendas sem tempo para a cena ${index}`);
    const own = footage.filter((c) => c.sceneIndex === index);
    return {
      index,
      narration: s.narration,
      spokenNarration: s.narration,
      startMs: t.startMs,
      endMs: t.endMs,
      beats: (s.beats ?? []).map((b) => ({ phrase: b.phrase, footageQuery: b.footageQuery })),
      clips: own.map((c, k) => {
        const path = toRunRelative(ctx.runDir, ctx.runId, c.path);
        return {
          id: `s${index}c${k}`,
          ...(c.beatIndex !== undefined ? { beatIndex: c.beatIndex } : {}),
          ...(c.borrowedFromScene !== undefined ? { borrowedFromScene: c.borrowedFromScene } : {}),
          media: media.get(path)!,
        };
      }),
    };
  });
  const project: VideoProject = {
    version: VIDEO_PROJECT_VERSION,
    runId: ctx.runId,
    durationMs: narration.durationMs,
    title: script.title,
    hook: script.hook,
    cta: script.cta,
    ...(script.overlayText !== undefined ? { overlayText: script.overlayText, baseOverlayText: script.overlayText } : {}),
    scenes,
    captions: {
      cues: captions.cues.map((c, i) => ({
        id: `q${i}`,
        text: normalizeText(c.text),
        startMs: c.startMs,
        endMs: c.endMs,
        words: c.words.map((w) => ({ word: w.word, startMs: w.startMs, endMs: w.endMs, ...(w.emphasis !== undefined ? { emphasis: w.emphasis } : {}) })),
      })),
    },
    ...(ctx.edits
      ? {
          edits: {
            cues: ctx.edits.cues.map((c, i) => ({ id: `e${i}`, atMs: c.atMs, assetId: c.assetId, kind: c.kind, placement: c.placement, durationMs: c.durationMs, intensity: c.intensity, why: c.why })),
            assets: ctx.edits.assets.map((a) => ({ id: a.id, kind: a.kind, source: a.source, license: a.license, attributionRequired: a.attributionRequired, ...(a.durationMs !== undefined ? { durationMs: a.durationMs } : {}) })),
            sfxVolume: ctx.edits.sfxVolume,
          },
        }
      : {}),
    candidates: [...media.values()],
  };
  const parsed = VideoProjectSchema.safeParse(project);
  if (!parsed.success) throw new Error(`contexto não vira projeto editável: ${parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  const problems = projectProblems(parsed.data);
  if (problems.length > 0) throw new Error(`contexto não vira projeto editável: ${problems.slice(0, 5).join("; ")}`);
  return parsed.data;
}

// ------------------------------------------------------------------------------------ invariantes

/** Invariantes do projeto inteiro (devolve problemas em português; vazio = consistente). */
export function projectProblems(project: VideoProject): string[] {
  const problems: string[] = [];
  const { scenes } = project;
  scenes.forEach((s, i) => {
    if (s.index !== i) problems.push(`cena na posição ${i} tem índice ${s.index}`);
    if (s.endMs <= s.startMs) problems.push(`cena ${i}: fim (${s.endMs} ms) não é depois do início (${s.startMs} ms)`);
    const next = scenes[i + 1];
    if (next && next.startMs !== s.endMs) problems.push(`cena ${i} e ${i + 1} não se encostam (buraco ou sobreposição)`);
  });
  if (scenes[0]?.startMs !== 0) problems.push("a primeira cena precisa começar em 0 ms");
  if (scenes[scenes.length - 1]?.endMs !== project.durationMs) problems.push("a última cena precisa terminar no fim da narração");
  const dup = (what: string, ids: string[]): void => {
    const seen = new Set<string>();
    for (const x of ids) {
      if (seen.has(x)) problems.push(`${what} duplicado: ${x}`);
      seen.add(x);
    }
  };
  dup("id de clipe", scenes.flatMap((s) => s.clips.map((c) => c.id)));
  dup("id de legenda", project.captions.cues.map((c) => c.id));
  dup("id de efeito", (project.edits?.cues ?? []).map((c) => c.id));
  const known = new Set(project.candidates.map((c) => c.path));
  for (const s of scenes) {
    for (const c of s.clips) {
      if (c.media.origin === "run" && !known.has(c.media.path)) problems.push(`clipe ${c.id}: ${c.media.path} não é um candidato do run`);
      if (c.borrowedFromScene !== undefined && (c.borrowedFromScene === s.index || c.borrowedFromScene >= scenes.length)) {
        problems.push(`clipe ${c.id}: cena de origem inválida`);
      }
    }
  }
  const assetIds = new Set((project.edits?.assets ?? []).map((a) => a.id));
  for (const c of project.edits?.cues ?? []) if (!assetIds.has(c.assetId)) problems.push(`efeito ${c.id}: asset ${c.assetId} não existe no plano`);
  return problems;
}

export interface ProjectFlags {
  /** O texto narrado mudou, mas o áudio é o antigo: rode o estágio 04 de novo para a voz acompanhar. */
  needsVoice: boolean;
  /** Texto narrado ou de capa mudou: a checagem de fatos precisa rodar de novo (o estágio 06 recusa antes). */
  needsFactCheck: boolean;
  changedScenes: number[];
}

export function projectFlags(project: VideoProject): ProjectFlags {
  const changedScenes = project.scenes.filter((s) => s.narration !== s.spokenNarration).map((s) => s.index);
  const overlayChanged = project.overlayText !== project.baseOverlayText;
  return { needsVoice: changedScenes.length > 0, needsFactCheck: changedScenes.length > 0 || overlayChanged, changedScenes };
}
