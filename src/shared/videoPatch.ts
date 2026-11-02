// Patches do projeto do vídeo (ver videoProject.ts): operações pequenas, VALIDADAS e puras.
//
// - validatePatch(project, patch): problemas em português, nunca lança.
// - applyPatch(project, patch): projeto novo (o original não é tocado); lança PatchError se inválido,
//   então um patch inválido nunca altera nada.
// - invertPatch(before, patch): o patch que desfaz (aplicar e depois desfazer devolve o projeto igual).
// Sem React e sem Node: a mesma regra serve ao painel, ao assistente de IA e ao app nativo.
import { z } from "zod";
import { EDIT_RULES } from "../orchestrator/lib/editPlan.js";
import {
  MAX_CAPTION_CHARS,
  MAX_CLIPS_PER_SCENE,
  MAX_NARRATION_CHARS,
  MAX_OVERLAY_CHARS,
  MIN_SCENE_MS,
  OWNER_LICENSES,
  ProjectEditCueSchema,
  ProjectMediaSchema,
  ProjectWordSchema,
  isSafeRelativePath,
  projectProblems,
  type ProjectCaptionCue,
  type ProjectClip,
  type ProjectMedia,
  type VideoProject,
} from "./videoProject.js";

// ------------------------------------------------------------------------------------ esquemas

const id = z.string().regex(/^[A-Za-z0-9_.-]{1,40}$/, "id: letras, números, _ . - (até 40)");
const sceneIndex = z.number().int().min(0).max(99);
const ms = z.number().int().min(0).max(15 * 60 * 1000);
const relPath = z.string().refine(isSafeRelativePath, "caminho precisa ser relativo à pasta do run, sem '..'");

/** Mídia de um patch: candidato do run (só o caminho; o resto vem do projeto) ou arquivo do dono com licença. */
export const MediaRefSchema = z.discriminatedUnion("origin", [
  z.strictObject({ origin: z.literal("run"), path: relPath }),
  z.strictObject({
    origin: z.literal("owner"),
    path: relPath,
    kind: z.enum(["video", "image"]),
    durationSeconds: z.number().finite().min(0).max(3600),
    width: z.number().finite().min(0).max(20000),
    height: z.number().finite().min(0).max(20000),
    license: z.enum(OWNER_LICENSES),
    creator: z.string().max(300).optional(),
    sourceUrl: z.string().max(2000).optional(),
    licenseUrl: z.string().max(2000).optional(),
    creatorUrl: z.string().max(2000).optional(),
    hasFace: z.boolean().optional(),
  }),
]);
export type MediaRef = z.infer<typeof MediaRefSchema>;

/** null = sem valor; ausente = padrão da operação (ver cada patch). */
const slot = {
  beatIndex: z.number().int().min(0).max(9).nullable().optional(),
  borrowedFromScene: z.number().int().min(0).max(99).nullable().optional(),
};

export const VideoPatchSchema = z.discriminatedUnion("op", [
  /** Troca a mídia do clipe `clipId` (mesma posição). O trecho (beat) do clipe antigo é herdado se não vier. */
  z.strictObject({ op: z.literal("replaceSceneClip"), sceneIndex, clipId: id, newClipId: id, media: MediaRefSchema, ...slot }),
  z.strictObject({ op: z.literal("insertSceneClip"), sceneIndex, index: z.number().int().min(0).max(20), clipId: id, media: MediaRefSchema, ...slot }),
  z.strictObject({ op: z.literal("removeSceneClip"), sceneIndex, clipId: id }),
  z.strictObject({ op: z.literal("reorderSceneClips"), sceneIndex, order: z.array(id).max(20) }),
  /** Move a fronteira: `startMs` é o novo início da cena (= fim da anterior). A cena 0 começa sempre em 0. */
  z.strictObject({ op: z.literal("setSceneTiming"), sceneIndex: sceneIndex.min(1), startMs: ms }),
  /** Muda o texto NARRADO (não o áudio): needsVoice + needsFactCheck. */
  z.strictObject({ op: z.literal("setSceneNarration"), sceneIndex, text: z.string().max(5000) }),
  /** Muda só a legenda exibida; `words` (tempos por palavra) vem do desfazer, senão é recalculado. */
  z.strictObject({ op: z.literal("setCaptionText"), cueId: id, text: z.string().max(1000), words: z.array(ProjectWordSchema).max(20).optional() }),
  /** Texto de capa; null remove. Muda o roteiro: needsFactCheck. */
  z.strictObject({ op: z.literal("setOverlayText"), text: z.string().max(1000).nullable() }),
  z.strictObject({ op: z.literal("addEditCue"), cue: ProjectEditCueSchema, index: z.number().int().min(0).max(50).optional() }),
  z.strictObject({ op: z.literal("removeEditCue"), cueId: id }),
]);
export type VideoPatch = z.infer<typeof VideoPatchSchema>;

export class PatchError extends Error {
  constructor(readonly problems: string[]) {
    super(`patch inválido: ${problems.join("; ")}`);
  }
}

/** O que o patch deixa pendente (os estágios que precisam rodar de novo para o vídeo ficar coerente). */
export function patchFlags(patch: VideoPatch): { needsVoice: boolean; needsFactCheck: boolean } {
  if (patch.op === "setSceneNarration") return { needsVoice: true, needsFactCheck: true };
  if (patch.op === "setOverlayText") return { needsVoice: false, needsFactCheck: true };
  return { needsVoice: false, needsFactCheck: false };
}

// ------------------------------------------------------------------------------------ utilidades

const hasControlChars = (t: string): boolean => [...t].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
const normalizeText = (t: string): string => t.trim().replace(/\s+/g, " ");

function ownerMedia(ref: Extract<MediaRef, { origin: "owner" }>): ProjectMedia {
  const own = ref.license === "minha";
  return {
    origin: "owner",
    path: ref.path,
    kind: ref.kind,
    durationSeconds: ref.kind === "image" ? 0 : ref.durationSeconds,
    width: ref.width,
    height: ref.height,
    source: own ? "Arquivo próprio do canal" : "Arquivo enviado pelo dono",
    sourceUrl: ref.sourceUrl ?? "",
    creator: ref.creator?.trim() ?? "",
    license: own ? "Própria" : ref.license,
    ...(ref.licenseUrl ? { licenseUrl: ref.licenseUrl } : {}),
    ...(ref.creatorUrl ? { creatorUrl: ref.creatorUrl } : {}),
    ...(ref.hasFace !== undefined ? { hasFace: ref.hasFace } : {}),
    ownerLicense: ref.license,
  };
}

/** A referência que reconstrói exatamente esta mídia (usada pelo desfazer). */
function refOf(media: ProjectMedia): MediaRef {
  if (media.origin === "run") return { origin: "run", path: media.path };
  return {
    origin: "owner",
    path: media.path,
    kind: media.kind,
    durationSeconds: media.durationSeconds,
    width: media.width,
    height: media.height,
    license: media.ownerLicense!,
    ...(media.creator ? { creator: media.creator } : {}),
    ...(media.sourceUrl ? { sourceUrl: media.sourceUrl } : {}),
    ...(media.licenseUrl ? { licenseUrl: media.licenseUrl } : {}),
    ...(media.creatorUrl ? { creatorUrl: media.creatorUrl } : {}),
    ...(media.hasFace !== undefined ? { hasFace: media.hasFace } : {}),
  };
}

/** Candidato do run (os campos de crédito vêm do projeto, nunca do patch) ou mídia do dono com licença. */
function resolveMedia(project: VideoProject, ref: MediaRef, problems: string[]): ProjectMedia | undefined {
  const media = ref.origin === "run" ? project.candidates.find((c) => c.path === ref.path) : ownerMedia(ref);
  if (!media) {
    problems.push(`${ref.path} não é um candidato do run (só vale o que o run já baixou ou um arquivo enviado com licença)`);
    return undefined;
  }
  const parsed = ProjectMediaSchema.safeParse(media);
  if (!parsed.success) {
    problems.push(...parsed.error.issues.map((i) => `mídia ${ref.path}: ${i.message}`));
    return undefined;
  }
  return structuredClone(parsed.data);
}

const slotValue = (given: number | null | undefined, fallback: number | undefined): number | undefined =>
  given === undefined ? fallback : (given ?? undefined);

function makeClip(clipId: string, media: ProjectMedia, beatIndex: number | undefined, borrowed: number | undefined): ProjectClip {
  return { id: clipId, ...(beatIndex !== undefined ? { beatIndex } : {}), ...(borrowed !== undefined ? { borrowedFromScene: borrowed } : {}), media };
}

/** Palavras novas para o texto novo: mesmas contagens mantêm os tempos; senão reparte o intervalo por tamanho. */
function rewordCue(cue: ProjectCaptionCue, text: string): ProjectCaptionCue["words"] {
  const tokens = text.split(" ");
  if (tokens.length === cue.words.length) return cue.words.map((w, i) => ({ ...w, word: tokens[i]! }));
  const total = tokens.reduce((n, t) => n + t.length, 0);
  const span = Math.max(0, cue.endMs - cue.startMs);
  let at = cue.startMs;
  return tokens.map((word, i) => {
    const end = i === tokens.length - 1 ? cue.endMs : Math.round(at + (span * word.length) / total);
    const w = { word, startMs: at, endMs: Math.max(at, end) };
    at = w.endMs;
    return w;
  });
}

// ------------------------------------------------------------------------------------ operações

type Outcome = { problems: string[] } | { project: VideoProject };
const fail = (...problems: string[]): Outcome => ({ problems });

/** Executa o patch num clone; qualquer problema devolve a lista e descarta o clone. */
function evaluate(input: VideoProject, rawPatch: unknown): Outcome {
  const parsedPatch = VideoPatchSchema.safeParse(rawPatch);
  if (!parsedPatch.success) return fail(...parsedPatch.error.issues.map((i) => `${i.path.join(".") || "patch"}: ${i.message}`));
  const patch = parsedPatch.data;
  const project = structuredClone(input);
  const problems: string[] = [];
  const scene = "sceneIndex" in patch ? project.scenes[patch.sceneIndex] : undefined;
  if ("sceneIndex" in patch && !scene) return fail(`cena ${patch.sceneIndex} não existe`);
  const clipIds = new Set(project.scenes.flatMap((s) => s.clips.map((c) => c.id)));

  switch (patch.op) {
    case "replaceSceneClip": {
      const at = scene!.clips.findIndex((c) => c.id === patch.clipId);
      if (at < 0) return fail(`clipe ${patch.clipId} não está na cena ${patch.sceneIndex}`);
      const old = scene!.clips[at]!;
      if (patch.newClipId !== patch.clipId && clipIds.has(patch.newClipId)) problems.push(`id de clipe já existe: ${patch.newClipId}`);
      const media = resolveMedia(project, patch.media, problems);
      const beat = slotValue(patch.beatIndex, old.beatIndex);
      if (beat !== undefined && beat >= Math.max(1, scene!.beats.length)) problems.push(`trecho ${beat} não existe na cena ${patch.sceneIndex}`);
      if (problems.length === 0 && media) scene!.clips[at] = makeClip(patch.newClipId, media, beat, slotValue(patch.borrowedFromScene, undefined));
      break;
    }
    case "insertSceneClip": {
      if (patch.index > scene!.clips.length) problems.push(`posição ${patch.index} fora da cena (tem ${scene!.clips.length} clipes)`);
      if (scene!.clips.length >= MAX_CLIPS_PER_SCENE) problems.push(`a cena já tem o máximo de ${MAX_CLIPS_PER_SCENE} clipes`);
      if (clipIds.has(patch.clipId)) problems.push(`id de clipe já existe: ${patch.clipId}`);
      const media = resolveMedia(project, patch.media, problems);
      const beat = slotValue(patch.beatIndex, undefined);
      if (beat !== undefined && beat >= Math.max(1, scene!.beats.length)) problems.push(`trecho ${beat} não existe na cena ${patch.sceneIndex}`);
      if (problems.length === 0 && media) scene!.clips.splice(patch.index, 0, makeClip(patch.clipId, media, beat, slotValue(patch.borrowedFromScene, undefined)));
      break;
    }
    case "removeSceneClip": {
      const at = scene!.clips.findIndex((c) => c.id === patch.clipId);
      if (at < 0) return fail(`clipe ${patch.clipId} não está na cena ${patch.sceneIndex}`);
      if (clipIds.size <= 1) return fail("o vídeo precisa de pelo menos uma mídia");
      scene!.clips.splice(at, 1);
      break;
    }
    case "reorderSceneClips": {
      const current = scene!.clips.map((c) => c.id);
      if (patch.order.length !== current.length || new Set(patch.order).size !== patch.order.length || !patch.order.every((x) => current.includes(x))) {
        return fail(`a nova ordem precisa ter exatamente os clipes da cena: ${current.join(", ")}`);
      }
      scene!.clips = patch.order.map((x) => scene!.clips.find((c) => c.id === x)!);
      break;
    }
    case "setSceneTiming": {
      const previous = project.scenes[patch.sceneIndex - 1]!;
      const current = scene!;
      if (patch.startMs < previous.startMs + MIN_SCENE_MS) problems.push(`a cena ${previous.index} ficaria com menos de ${MIN_SCENE_MS} ms`);
      if (patch.startMs > current.endMs - MIN_SCENE_MS) problems.push(`a cena ${current.index} ficaria com menos de ${MIN_SCENE_MS} ms`);
      if (patch.startMs > project.durationMs) problems.push("fora da duração da narração");
      if (problems.length === 0) {
        previous.endMs = patch.startMs;
        current.startMs = patch.startMs;
      }
      break;
    }
    case "setSceneNarration": {
      if (patch.text.trim().length === 0) problems.push("texto narrado vazio");
      if (patch.text.length > MAX_NARRATION_CHARS) problems.push(`texto narrado com mais de ${MAX_NARRATION_CHARS} caracteres`);
      if (hasControlChars(patch.text)) problems.push("texto narrado com caracteres de controle");
      if (problems.length === 0) scene!.narration = patch.text;
      break;
    }
    case "setCaptionText": {
      const cue = project.captions.cues.find((c) => c.id === patch.cueId);
      if (!cue) return fail(`legenda ${patch.cueId} não existe`);
      const text = normalizeText(patch.text);
      if (text.length === 0) problems.push("legenda vazia");
      if (text.length > MAX_CAPTION_CHARS) problems.push(`legenda com mais de ${MAX_CAPTION_CHARS} caracteres`);
      if (hasControlChars(text)) problems.push("legenda com caracteres de controle");
      if (patch.words?.some((w) => w.endMs < w.startMs || w.endMs > project.durationMs)) problems.push("tempos das palavras fora da narração");
      if (problems.length === 0) {
        cue.text = text;
        cue.words = patch.words ?? rewordCue(cue, text);
      }
      break;
    }
    case "setOverlayText": {
      if (patch.text === null) delete project.overlayText;
      else {
        if (patch.text.trim().length === 0) problems.push("texto de capa vazio (use null para remover)");
        if (patch.text.length > MAX_OVERLAY_CHARS) problems.push(`texto de capa com mais de ${MAX_OVERLAY_CHARS} caracteres`);
        if (hasControlChars(patch.text)) problems.push("texto de capa com caracteres de controle");
        if (problems.length === 0) project.overlayText = patch.text;
      }
      break;
    }
    case "addEditCue": {
      problems.push(...editCueProblems(project, patch.cue));
      const list = project.edits?.cues;
      if (list && patch.index !== undefined && patch.index > list.length) problems.push(`posição ${patch.index} fora da lista de efeitos`);
      if (problems.length === 0 && list) {
        const later = list.findIndex((c) => c.atMs > patch.cue.atMs); // sem posição: entra ordenado por tempo
        list.splice(patch.index ?? (later < 0 ? list.length : later), 0, patch.cue);
      }
      break;
    }
    case "removeEditCue": {
      const list = project.edits?.cues;
      const at = list?.findIndex((c) => c.id === patch.cueId) ?? -1;
      if (!list || at < 0) return fail(`efeito ${patch.cueId} não existe`);
      list.splice(at, 1);
      break;
    }
  }
  if (problems.length > 0) return { problems };
  const broken = projectProblems(project);
  return broken.length > 0 ? { problems: broken } : { project };
}

/** Efeito novo contra o plano e as janelas da 05b (gancho, final, espaçamento, máximo): mesmas regras do estágio. */
function editCueProblems(project: VideoProject, cue: z.infer<typeof ProjectEditCueSchema>): string[] {
  const edits = project.edits;
  if (!edits) return ["este run não tem plano de edições (05b): não há figurinhas/sons disponíveis"];
  const out: string[] = [];
  if (edits.cues.some((c) => c.id === cue.id)) out.push(`id de efeito já existe: ${cue.id}`);
  const asset = edits.assets.find((a) => a.id === cue.assetId);
  if (!asset) return [...out, `asset ${cue.assetId} não existe no plano de edições`];
  if (asset.kind !== cue.kind) out.push(`${cue.assetId} é ${asset.kind}, não ${cue.kind}`);
  if (cue.atMs < EDIT_RULES.hookMs) out.push(`efeito antes de ${EDIT_RULES.hookMs} ms cai no gancho`);
  if (cue.atMs > project.durationMs - EDIT_RULES.tailMs) out.push(`efeito nos últimos ${EDIT_RULES.tailMs} ms cai no final`);
  if (cue.kind === "sfx") {
    if (cue.durationMs > EDIT_RULES.sfxMaxMs) out.push(`som com mais de ${EDIT_RULES.sfxMaxMs} ms`);
  } else if (cue.durationMs < EDIT_RULES.stickerMinMs || cue.durationMs > EDIT_RULES.stickerMaxMs) {
    out.push(`figurinha precisa durar de ${EDIT_RULES.stickerMinMs} a ${EDIT_RULES.stickerMaxMs} ms`);
  }
  if (edits.cues.some((c) => Math.abs(c.atMs - cue.atMs) < EDIT_RULES.minGapMs)) out.push(`menos de ${EDIT_RULES.minGapMs} ms de outro efeito`);
  if (edits.cues.length >= 20) out.push("máximo de 20 efeitos por vídeo");
  return out;
}

// ------------------------------------------------------------------------------------ API pública

/** Problemas em português (vazio = pode aplicar). Nunca lança, mesmo com lixo no lugar do patch. */
export function validatePatch(project: VideoProject, patch: unknown): string[] {
  try {
    const out = evaluate(project, patch);
    return "problems" in out ? out.problems : [];
  } catch (error) {
    return [`patch não pôde ser avaliado: ${error instanceof Error ? error.message : String(error)}`];
  }
}

/** Projeto novo com o patch aplicado; o de entrada nunca é alterado. Lança PatchError se inválido. */
export function applyPatch(project: VideoProject, patch: unknown): VideoProject {
  let out: Outcome;
  try {
    out = evaluate(project, patch);
  } catch (error) {
    throw new PatchError([`patch não pôde ser avaliado: ${error instanceof Error ? error.message : String(error)}`]);
  }
  if ("problems" in out) throw new PatchError(out.problems);
  return out.project;
}

/** O patch que desfaz `patch` sobre `before`. Lança PatchError se o patch não é válido em `before`. */
export function invertPatch(before: VideoProject, patch: VideoPatch): VideoPatch {
  const problems = validatePatch(before, patch);
  if (problems.length > 0) throw new PatchError(problems);
  const scene = "sceneIndex" in patch ? before.scenes[patch.sceneIndex]! : undefined;
  const slots = (c: ProjectClip) => ({ beatIndex: c.beatIndex ?? null, borrowedFromScene: c.borrowedFromScene ?? null });
  switch (patch.op) {
    case "replaceSceneClip": {
      const old = scene!.clips.find((c) => c.id === patch.clipId)!;
      return { op: "replaceSceneClip", sceneIndex: patch.sceneIndex, clipId: patch.newClipId, newClipId: old.id, media: refOf(old.media), ...slots(old) };
    }
    case "insertSceneClip":
      return { op: "removeSceneClip", sceneIndex: patch.sceneIndex, clipId: patch.clipId };
    case "removeSceneClip": {
      const at = scene!.clips.findIndex((c) => c.id === patch.clipId);
      const old = scene!.clips[at]!;
      return { op: "insertSceneClip", sceneIndex: patch.sceneIndex, index: at, clipId: old.id, media: refOf(old.media), ...slots(old) };
    }
    case "reorderSceneClips":
      return { op: "reorderSceneClips", sceneIndex: patch.sceneIndex, order: scene!.clips.map((c) => c.id) };
    case "setSceneTiming":
      return { op: "setSceneTiming", sceneIndex: patch.sceneIndex, startMs: scene!.startMs };
    case "setSceneNarration":
      return { op: "setSceneNarration", sceneIndex: patch.sceneIndex, text: scene!.narration };
    case "setCaptionText": {
      const cue = before.captions.cues.find((c) => c.id === patch.cueId)!;
      return { op: "setCaptionText", cueId: cue.id, text: cue.text, words: structuredClone(cue.words) };
    }
    case "setOverlayText":
      return { op: "setOverlayText", text: before.overlayText ?? null };
    case "addEditCue":
      return { op: "removeEditCue", cueId: patch.cue.id };
    case "removeEditCue": {
      const at = before.edits!.cues.findIndex((c) => c.id === patch.cueId);
      return { op: "addEditCue", cue: structuredClone(before.edits!.cues[at]!), index: at };
    }
  }
}
