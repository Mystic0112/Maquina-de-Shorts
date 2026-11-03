// Persistência das edições do "projeto do vídeo" (contrato em src/shared/videoProject.ts) SEM perder o original.
//
// - render_output/<runId>/project.edits.json guarda: hash do contexto-base, o snapshot dos candidatos de mídia,
//   os patches aplicados (cada um com o patch que o desfaz) e a pilha de refazer. O context.json NUNCA é tocado.
// - applyEditsToContext(ctx, edits) é PURA: devolve o RunContext derivado que o estágio 06 usa. Ali moram as
//   decisões de segurança (ver o topo de videoProject.ts): hashes recalculados, ownerApproved só nos clipes
//   que o dono escolheu, regra dos 60% reavaliada e checagem de fatos mantida presa ao roteiro antigo quando
//   o texto narrado ou de capa mudou (então contentBindingProblems recusa o render).
// - Escritas: trava de arquivo + escrita atômica; duas gravações simultâneas nunca se misturam.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readFile, realpath, rm } from "node:fs/promises";
import { join, sep } from "node:path";
import { z } from "zod";
import { VideoPatchSchema, applyPatch, invertPatch, validatePatch, type VideoPatch } from "../../shared/videoPatch.js";
import {
  ProjectMediaSchema,
  buildVideoProject,
  mediaFromClip,
  projectFlags,
  toRunRelative,
  isSafeRelativePath,
  type ProjectFlags,
  type ProjectMedia,
  type VideoProject,
} from "../../shared/videoProject.js";
import type { FootageClip, RunContext } from "../types.js";
import { footageHash, contentBindingProblems, scriptHash } from "./contentHash.js";
import { readJsonIfExists, withFileLock, writeFileAtomic } from "./fileLock.js";
import { probeVideo } from "./ffmpeg.js";
import { assessQuality } from "./relevance.js";
import { VERDICTS_FILE } from "./verdictLog.js";
import { creditsFitDescription, usableCreatorName } from "../stages/07-generateMetadata.js";

export const EDITS_FILE = "project.edits.json";
const LOCK_FILE = "project.edits.lock";
const LOCK = { staleMs: 60_000, waitMs: 10_000 } as const;

const EntrySchema = z.object({ patch: VideoPatchSchema, inverse: VideoPatchSchema, at: z.string() });
export const ProjectEditsSchema = z.object({
  version: z.literal(1),
  /** Hash do contexto-base no ato da primeira edição: se um estágio rodar de novo, as edições ficam velhas. */
  baseHash: z.string(),
  /** Mídias do run que o dono pode escolher (snapshot, para o histórico reproduzir sempre o mesmo projeto). */
  candidates: z.array(ProjectMediaSchema),
  applied: z.array(EntrySchema),
  /** Patches desfeitos que ainda podem ser refeitos (vazia depois de qualquer edição nova). */
  redo: z.array(EntrySchema),
});
export type ProjectEdits = z.infer<typeof ProjectEditsSchema>;

export class EditsStaleError extends Error {
  constructor() {
    super("o contexto original mudou depois das edições (um estágio rodou de novo): descarte as edições ou refaça-as");
  }
}

// ------------------------------------------------------------------------------------ hash do contexto-base

const sha256 = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Só o que as edições leem do contexto; caminhos relativos ao run (mover a pasta não deixa as edições velhas). */
export function baseHashOf(ctx: RunContext): string {
  return sha256({
    script: ctx.script,
    footage: (ctx.footage ?? []).map((c) => ({ ...c, path: toRunRelative(ctx.runDir, ctx.runId, c.path) })),
    narration: ctx.narration && { durationMs: ctx.narration.durationMs, words: ctx.narration.words },
    captions: ctx.captions,
    edits: ctx.edits && { cues: ctx.edits.cues, sfxVolume: ctx.edits.sfxVolume, assets: ctx.edits.assets.map(({ path: _path, ...a }) => a) },
    factCheck: ctx.factCheck,
    quality: ctx.quality,
  });
}

// ------------------------------------------------------------------------------------ contexto derivado (puro)

/** Projeto = contexto-base + patches aplicados em ordem. Lança se o histórico não reproduz (arquivo corrompido). */
export function replayProject(ctx: RunContext, edits: ProjectEdits): VideoProject {
  return edits.applied.reduce((project, entry) => applyPatch(project, entry.patch), buildVideoProject(ctx, { candidates: edits.candidates }));
}

const absoluteOf = (runDir: string, rel: string): string => join(runDir, ...rel.split("/"));

/** Chave de identidade de um clipe: igual = o MESMO clipe que o revisor automático avaliou. */
const clipKey = (sceneIndex: number, path: string, c: { sourceUrl: string; kind: string; beatIndex?: number; borrowedFromScene?: number }): string =>
  JSON.stringify([sceneIndex, path, c.sourceUrl, c.kind, c.beatIndex ?? null, c.borrowedFromScene ?? null]);

/** Tira a nota do revisor (não vale mais: o texto narrado da cena mudou depois dela). */
function withoutReview(clip: FootageClip): FootageClip {
  const { relevanceMatches: _m, relevanceScore: _s, relevanceReason: _r, ...rest } = clip;
  return rest;
}

/**
 * O RunContext que o estágio 06 (e o 07/08, para os créditos) deve usar. Sem edições aplicadas devolve `ctx`
 * (o mesmo objeto). Nunca grava nada; o chamador NÃO deve persistir o derivado sobre o context.json.
 */
export function applyEditsToContext(ctx: RunContext, edits: ProjectEdits): RunContext {
  if (edits.applied.length === 0) return ctx;
  if (edits.baseHash !== baseHashOf(ctx)) throw new EditsStaleError();
  const project = replayProject(ctx, edits);
  const script = ctx.script!;
  const flags = projectFlags(project);
  const changed = new Set(flags.changedScenes);

  // Roteiro: só texto narrado e de capa mudam. Igual ao original = mesmo objeto (o hash não muda).
  const overlayChanged = project.overlayText !== script.overlayText;
  const derivedScript = flags.changedScenes.length === 0 && !overlayChanged
    ? script
    : (() => {
        const { overlayText: _o, ...rest } = script;
        return {
          ...rest,
          scenes: script.scenes.map((s, i) => ({ ...s, narration: project.scenes[i]!.narration })),
          ...(project.overlayText !== undefined ? { overlayText: project.overlayText } : {}),
        };
      })();

  // Clipes: o clipe IGUAL a um original mantém tudo (inclusive a nota do revisor); qualquer outro é escolha do dono.
  const pool = (ctx.footage ?? []).map((clip) => ({ clip, key: clipKey(clip.sceneIndex, toRunRelative(ctx.runDir, ctx.runId, clip.path), clip), used: false }));
  const footage: FootageClip[] = project.scenes.flatMap((scene) =>
    scene.clips.map((c): FootageClip => {
      const key = clipKey(scene.index, c.media.path, { ...c.media, beatIndex: c.beatIndex, borrowedFromScene: c.borrowedFromScene });
      const original = c.media.origin === "run" ? pool.find((p) => !p.used && p.key === key) : undefined;
      if (original) {
        original.used = true;
        return changed.has(scene.index) ? withoutReview(original.clip) : original.clip;
      }
      const m = c.media;
      return {
        sceneIndex: scene.index,
        path: absoluteOf(ctx.runDir, m.path),
        kind: m.kind,
        durationSeconds: m.durationSeconds,
        width: m.width,
        height: m.height,
        source: m.source,
        sourceUrl: m.sourceUrl,
        creator: m.creator,
        license: m.license,
        ...(m.licenseUrl ? { licenseUrl: m.licenseUrl } : {}),
        ...(m.creatorUrl ? { creatorUrl: m.creatorUrl } : {}),
        ...(m.hasFace !== undefined ? { hasFace: m.hasFace } : {}),
        ...(c.beatIndex !== undefined ? { beatIndex: c.beatIndex } : {}),
        ...(c.borrowedFromScene !== undefined ? { borrowedFromScene: c.borrowedFromScene } : {}),
        ownerApproved: true,
      };
    }),
  );
  // Clipes que o projeto não representa (cena fora do roteiro) seguem como estavam.
  footage.push(...(ctx.footage ?? []).filter((c) => c.sceneIndex < 0 || c.sceneIndex >= script.scenes.length));

  const derived: RunContext = {
    ...ctx,
    script: derivedScript,
    footage,
    captions: {
      cues: project.captions.cues.map((c) => ({ text: c.text, startMs: c.startMs, endMs: c.endMs, words: c.words.map((w) => ({ ...w })) })),
      scenes: project.scenes.map((s) => ({ sceneIndex: s.index, startMs: s.startMs, endMs: s.endMs })),
    },
  };
  if (ctx.edits && project.edits) derived.edits = { ...ctx.edits, cues: project.edits.cues.map(({ id: _id, ...cue }) => cue) };

  // Checagem de fatos: NÃO é refeita. Se o roteiro mudou, o veredito antigo fica preso ao hash antigo.
  if (ctx.factCheck && derivedScript !== script) derived.factCheck = { ...ctx.factCheck, scriptHash: ctx.factCheck.scriptHash ?? scriptHash(script) };

  // Trava de imagens: hash novo e regra dos 60% reavaliada contando os clipes aprovados pelo dono.
  const q = ctx.quality;
  if (q) {
    const recount = q.verdict === "skipped" ? {} : assessQuality(footage, script.scenes.length, { enabled: true, minScore: q.minScore }, q.minPassingSceneRatio);
    derived.quality = { ...q, ...recount, contentHash: footageHash(derivedScript, footage) };
  }
  return derived;
}

/**
 * Problemas do contexto derivado que o estágio 06 deve tratar como bloqueio (junto com o contentBindingProblems
 * que ele já roda): hash do roteiro/clipes, licença de arquivo do dono, arquivo ausente, créditos que não cabem.
 */
export function editedContextProblems(ctx: RunContext): string[] {
  const problems = contentBindingProblems(ctx, { requireHashes: false });
  if (ctx.quality?.verdict === "fail") problems.push(`trava de qualidade das imagens: ${ctx.quality.reason ?? "reprovada"}`);
  for (const clip of ctx.footage ?? []) {
    if (clip.ownerApproved !== true) continue;
    if (!existsSync(clip.path)) problems.push(`arquivo da mídia escolhida não existe: ${clip.path.split(/[\\/]/).pop()}`);
    if (/^cc[\s-]*by\b/i.test(clip.license) && (!usableCreatorName(clip.creator) || !/^https?:\/\//i.test(clip.sourceUrl))) {
      problems.push(`mídia CC BY sem autor e link: ${clip.path.split(/[\\/]/).pop()}`);
    }
    if (clip.license.trim() === "") problems.push(`mídia sem licença declarada: ${clip.path.split(/[\\/]/).pop()}`);
  }
  if (ctx.script && ctx.footage && !creditsFitDescription(ctx.script, ctx.footage)) problems.push("os créditos das imagens não cabem na descrição do YouTube (5000 caracteres)");
  return problems;
}

// ------------------------------------------------------------------------------------ arquivo de edições

const editsFile = (runDir: string): string => join(runDir, EDITS_FILE);

/** Edições do run, ou undefined se nunca houve (ou se o arquivo não for válido). */
export async function loadEdits(runDir: string): Promise<ProjectEdits | undefined> {
  const raw = await readJsonIfExists(editsFile(runDir));
  if (raw === undefined) return undefined;
  const parsed = ProjectEditsSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${EDITS_FILE} inválido: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** Contexto que o estágio 06 usa: o original quando não há edições aplicadas. */
export async function resolveEditedContext(ctx: RunContext): Promise<RunContext> {
  const edits = await loadEdits(ctx.runDir);
  return edits ? applyEditsToContext(ctx, edits) : ctx;
}

async function saveEdits(runDir: string, edits: ProjectEdits): Promise<void> {
  await writeFileAtomic(editsFile(runDir), `${JSON.stringify(edits, null, 2)}\n`);
}

const withLock = <T>(runDir: string, fn: () => Promise<T>): Promise<T> => withFileLock(join(runDir, LOCK_FILE), LOCK, fn);

// ------------------------------------------------------------------------------------ candidatos do run

export type ProbeFn = (file: string) => Promise<{ durationSeconds: number; width: number; height: number }>;

/** O arquivo existe, é regular (não link) e está de fato dentro da pasta do run. */
export async function fileInsideRun(runDir: string, rel: string): Promise<boolean> {
  if (!isSafeRelativePath(rel)) return false;
  try {
    const file = join(runDir, ...rel.split("/"));
    if (!(await lstat(file)).isFile()) return false;
    const root = await realpath(runDir);
    return (await realpath(file)).startsWith(root + sep);
  } catch {
    return false;
  }
}

/** Mídias que o run já baixou e revisou (footage_verdicts.jsonl) e ainda estão no disco; os clipes atuais entram sozinhos. */
export async function loadCandidates(ctx: RunContext, probe: ProbeFn = probeVideo): Promise<ProjectMedia[]> {
  let text = "";
  try {
    text = await readFile(join(ctx.runDir, VERDICTS_FILE), "utf8");
  } catch {
    return [];
  }
  const known = new Map((ctx.footage ?? []).map((c) => [toRunRelative(ctx.runDir, ctx.runId, c.path), mediaFromClip(c, ctx.runDir, ctx.runId)]));
  const out = new Map<string, ProjectMedia>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let rec: Record<string, any>;
    try {
      rec = JSON.parse(line) as Record<string, any>;
    } catch {
      continue;
    }
    const path = String(rec.clipPath ?? "");
    if (out.has(path) || known.has(path) || !(await fileInsideRun(ctx.runDir, path))) continue;
    const kind = rec.kind === "image" ? "image" : "video";
    let duration = 0;
    let width = Number(rec.width) || 0;
    let height = Number(rec.height) || 0;
    if (kind === "video") {
      try {
        ({ durationSeconds: duration, width, height } = await probe(join(ctx.runDir, ...path.split("/"))));
      } catch {
        continue; // sem duração confiável o vídeo não serve
      }
    }
    const media: ProjectMedia = {
      origin: "run", path, kind, durationSeconds: duration, width, height,
      source: String(rec.source ?? ""), sourceUrl: String(rec.sourceUrl ?? ""), creator: String(rec.creator ?? ""), license: String(rec.license ?? ""),
      ...(typeof rec.verdict?.showsFace === "boolean" ? { hasFace: rec.verdict.showsFace } : {}),
      ...(rec.verdict ? { review: { score: Number(rec.penalized?.scoreAfter ?? rec.verdict.score), matches: rec.verdict.matches === true } } : {}),
    };
    if (ProjectMediaSchema.safeParse(media).success) out.set(path, media);
  }
  return [...out.values()];
}

// ------------------------------------------------------------------------------------ operações do dono

export interface EditDeps {
  probe?: ProbeFn;
  now?: () => Date;
}

export interface EditState {
  project: VideoProject;
  flags: ProjectFlags;
  canUndo: boolean;
  canRedo: boolean;
}
export type EditResult = ({ ok: true } & EditState) | { ok: false; problems: string[] };

async function currentEdits(ctx: RunContext, deps: EditDeps): Promise<ProjectEdits> {
  const existing = await loadEdits(ctx.runDir);
  if (existing) {
    if (existing.baseHash !== baseHashOf(ctx)) throw new EditsStaleError();
    return existing;
  }
  return { version: 1, baseHash: baseHashOf(ctx), candidates: await loadCandidates(ctx, deps.probe), applied: [], redo: [] };
}

const stateOf = (ctx: RunContext, edits: ProjectEdits): EditState => {
  const project = replayProject(ctx, edits);
  return { project, flags: projectFlags(project), canUndo: edits.applied.length > 0, canRedo: edits.redo.length > 0 };
};

/** Projeto atual (original + edições) sem gravar nada. */
export async function getEditState(ctx: RunContext, deps: EditDeps = {}): Promise<EditState> {
  return stateOf(ctx, await currentEdits(ctx, deps));
}

/** Valida e grava um patch. Qualquer problema (inclusive arquivo ausente) devolve a lista sem gravar nada. */
export async function applyEdit(ctx: RunContext, rawPatch: unknown, deps: EditDeps = {}): Promise<EditResult> {
  return withLock(ctx.runDir, async () => {
    let edits: ProjectEdits;
    try {
      edits = await currentEdits(ctx, deps);
    } catch (error) {
      return { ok: false, problems: [error instanceof Error ? error.message : String(error)] };
    }
    const project = replayProject(ctx, edits);
    const problems = validatePatch(project, rawPatch);
    if (problems.length > 0) return { ok: false, problems };
    const patch: VideoPatch = VideoPatchSchema.parse(rawPatch);
    if ((patch.op === "replaceSceneClip" || patch.op === "insertSceneClip") && !(await fileInsideRun(ctx.runDir, patch.media.path))) {
      return { ok: false, problems: [`o arquivo ${patch.media.path} não existe dentro da pasta do run`] };
    }
    const entry = { patch, inverse: invertPatch(project, patch), at: (deps.now?.() ?? new Date()).toISOString() };
    const next: ProjectEdits = { ...edits, applied: [...edits.applied, entry], redo: [] };
    await saveEdits(ctx.runDir, next);
    return { ok: true, ...stateOf(ctx, next) };
  });
}

export async function undoEdit(ctx: RunContext, deps: EditDeps = {}): Promise<EditResult> {
  return withLock(ctx.runDir, async () => {
    const edits = await currentEdits(ctx, deps);
    const last = edits.applied[edits.applied.length - 1];
    if (!last) return { ok: false, problems: ["não há nada para desfazer"] };
    const next: ProjectEdits = { ...edits, applied: edits.applied.slice(0, -1), redo: [...edits.redo, last] };
    await saveEdits(ctx.runDir, next);
    return { ok: true, ...stateOf(ctx, next) };
  });
}

export async function redoEdit(ctx: RunContext, deps: EditDeps = {}): Promise<EditResult> {
  return withLock(ctx.runDir, async () => {
    const edits = await currentEdits(ctx, deps);
    const entry = edits.redo[edits.redo.length - 1];
    if (!entry) return { ok: false, problems: ["não há nada para refazer"] };
    const problems = validatePatch(replayProject(ctx, edits), entry.patch);
    if (problems.length > 0) return { ok: false, problems };
    const next: ProjectEdits = { ...edits, applied: [...edits.applied, entry], redo: edits.redo.slice(0, -1) };
    await saveEdits(ctx.runDir, next);
    return { ok: true, ...stateOf(ctx, next) };
  });
}

/** Volta ao original: apaga o histórico. Os arquivos em owner_media/ ficam (o dono pode reaproveitá-los). */
export async function discardEdits(runDir: string): Promise<void> {
  await withLock(runDir, () => rm(editsFile(runDir), { force: true }));
}

/**
 * O contexto que um estágio deve LER (o original com as edições do dono) e os motivos para NÃO seguir: edições velhas
 * (um estágio rodou de novo depois) ou travas do contexto derivado (hash, qualidade, licença do arquivo do dono).
 * Sem edições, é o próprio contexto e nenhum problema.
 */
export async function effectiveContext(ctx: RunContext): Promise<{ ctx: RunContext; problems: string[] }> {
  try {
    const edited = await resolveEditedContext(ctx);
    return { ctx: edited, problems: edited === ctx ? [] : editedContextProblems(edited) };
  } catch (error) {
    if (error instanceof EditsStaleError) return { ctx, problems: [error.message] };
    throw error;
  }
}

/** Os campos que as edições derivam; o contexto GRAVADO em context.json mantém sempre os originais. */
export function withOriginalContent(derived: RunContext, original: RunContext): RunContext {
  const out: RunContext = { ...derived, script: original.script, footage: original.footage, captions: original.captions, quality: original.quality, factCheck: original.factCheck };
  if (original.edits === undefined) delete out.edits;
  else out.edits = original.edits;
  return out;
}
