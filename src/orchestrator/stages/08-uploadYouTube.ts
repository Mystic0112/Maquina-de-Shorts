// Stage 08 — publishing. Keeps its historical name (the dashboard parses "08-uploadYouTube" in the logs)
// but now runs every enabled publisher from src/orchestrator/publishers/ (YouTube, then Instagram Reels).

import { loadConfig } from "../lib/config.js";
import { withFileLock } from "../lib/fileLock.js";
import { getLogger } from "../lib/logger.js";
import { saveRunContext } from "../lib/runContext.js";
import { appendUploadRecord, readHistoryRecords, UPLOAD_LOCK, uploadLockPath } from "../lib/uploadHistory.js";
import { createPublishers, sharedGateSettings } from "../publishers/index.js";
import { journalFile, publishAll, UploadBlockedError, type PublishDeps } from "../publishers/runner.js";
import { effectiveContext, withOriginalContent } from "../lib/videoProjectStore.js";
import { StageFailedError } from "../lib/rejection.js";
import { createYouTubeUploader, type UploadDeps } from "../publishers/youtube.js";
import type { RunContext } from "../types.js";

// Re-exports: callers and tests written against the YouTube-only stage keep working.
export { publishBlockers } from "../publishers/gates.js";
export { isLockedPrivate, LEGACY_YOUTUBE_JOURNAL, readPublishJournal, UploadBlockedError } from "../publishers/runner.js";
export {
  buildVideoResource,
  createYouTubeUploader,
  LOCKED_PRIVATE_WARNING,
  resolveUploadSettings,
  uploadRun,
  videoUrl,
  type UploadDeps,
  type UploadSessionHooks,
  type UploadSettings,
  type YouTubeUploader,
} from "../publishers/youtube.js";

/** YouTube's journal file in the run dir (the legacy "upload.journal.json" is still read and migrated). */
export const JOURNAL_FILE = journalFile("youtube");

export const defaultPublishDeps: PublishDeps = {
  readHistory: () => readHistoryRecords(),
  appendHistory: (record) => appendUploadRecord(record),
  now: () => new Date(),
  lock: (fn) => withFileLock(uploadLockPath(), UPLOAD_LOCK, fn),
  saveContext: saveRunContext,
};

/** Defaults for the YouTube-only `uploadRun` entry point. */
export const defaultUploadDeps: UploadDeps = { ...defaultPublishDeps, createUploader: createYouTubeUploader };

export async function run(ctx: RunContext): Promise<RunContext> {
  const config = loadConfig();
  // The gates and the captions read the images the owner's review edits made the video use; context.json keeps the
  // original (everything that is saved goes back through withOriginalContent).
  const { ctx: effective, problems } = await effectiveContext(ctx);
  const deps: PublishDeps = { ...defaultPublishDeps, saveContext: (saved) => defaultPublishDeps.saveContext!(withOriginalContent(saved, ctx)) };
  try {
    return withOriginalContent(await publishAll(effective, createPublishers(config), sharedGateSettings(config), deps, getLogger(ctx.runId), problems), ctx);
  } catch (error) {
    if (error instanceof StageFailedError) {
      const restored = withOriginalContent(error.ctx, ctx);
      throw error instanceof UploadBlockedError ? new UploadBlockedError(error.message, restored) : new StageFailedError(error.message, restored);
    }
    throw error;
  }
}
