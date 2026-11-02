import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { reviewApp } from "../../dashboard/server/review.js";
import { readRenderState, writeRenderState } from "../../src/orchestrator/lib/review.js";
import { saveRunContext } from "../../src/orchestrator/lib/runContext.js";
import type { RunContext } from "../../src/orchestrator/types.js";

const ID = "20261102-120000-ab12";
const OTHER = "20261102-130000-cd34";
const JSON_HEADERS = { "Content-Type": "application/json" };

let root = "";
let server: Server;
let base = "";
let release: () => void = () => undefined;
/** Stands in for the child process: writes the same state file the real one does, then waits to be released. */
const startRender = vi.fn(async (runId: string): Promise<number> => {
  await writeRenderState(join(root, runId), { state: "running", pid: process.pid, startedAt: new Date().toISOString() });
  await new Promise<void>((resolve) => (release = resolve));
  await writeRenderState(join(root, runId), { state: "ok", startedAt: "2026-11-02T12:00:00.000Z", finishedAt: new Date().toISOString(), message: "Render concluído." });
  return 0;
});

async function make(runId: string, over: Partial<RunContext>): Promise<void> {
  mkdirSync(join(root, runId), { recursive: true });
  await saveRunContext({ runId, runDir: join(root, runId), createdAt: "2026-11-02T12:00:00.000Z", script: { title: "Título de teste", hook: "", cta: "", language: "pt-BR", scenes: [{ narration: "n", footageQuery: "q" }] }, ...over });
}
const post = (path: string, headers: Record<string, string> = JSON_HEADERS): Promise<Response> => fetch(`${base}${path}`, { method: "POST", headers });
const json = async (res: Response): Promise<Record<string, any>> => (await res.json()) as Record<string, any>;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "review-routes-"));
  const app = reviewApp({ root, startRender });
  await new Promise<void>((resolve) => (server = app.listen(0, "127.0.0.1", () => resolve())));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/review`;
});
afterAll(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});
beforeEach(async () => {
  startRender.mockClear();
  rmSync(join(root, ID), { recursive: true, force: true });
  rmSync(join(root, OTHER), { recursive: true, force: true });
  await make(ID, { review: { status: "awaiting", at: "2026-11-02T12:30:00.000Z" } });
});

describe("/api/review", () => {
  it("lists the runs waiting for review (not the automatic ones, not the rendered ones)", async () => {
    await make(OTHER, {}); // automatic run, no review
    const body = await json(await fetch(base));
    expect(body["runs"]).toEqual([{ runId: ID, title: "Título de teste", status: "awaiting", at: "2026-11-02T12:30:00.000Z", sceneCount: 1, render: { state: "idle" } }]);
    await make(ID, { review: { status: "approved", at: "x" }, render: { videoPath: "/v.mp4", durationSeconds: 1, width: 1, height: 1 } });
    expect((await json(await fetch(base)))["runs"]).toEqual([]);
  });

  it("approve marks the run and starts nothing; mutations need a JSON content type", async () => {
    expect((await post(`/${ID}/approve`, {})).status).toBe(415);
    const res = await post(`/${ID}/approve`);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body["review"]).toMatchObject({ status: "approved" });
    expect(body["message"]).toMatch(/Nada foi renderizado nem publicado/);
    expect(startRender).not.toHaveBeenCalled();
    expect((await json(await fetch(`${base}/${ID}/status`)))["review"]).toMatchObject({ status: "approved" });
    expect((await post(`/${ID}/approve`)).status).toBe(200); // idempotent
  });

  it("render is refused before the approval and does not start anything", async () => {
    const res = await post(`/${ID}/render`);
    expect(res.status).toBe(409);
    expect((await json(res))["message"]).toMatch(/Aprove a revisão/);
    expect(startRender).not.toHaveBeenCalled();
  });

  it("render after approval answers at once (202), runs one at a time per run and reports the end", async () => {
    await post(`/${ID}/approve`);
    const res = await post(`/${ID}/render`);
    expect(res.status).toBe(202); // did not wait for the render
    expect((await json(res))["render"]).toMatchObject({ state: "running" });
    expect(startRender).toHaveBeenCalledTimes(1);
    expect(startRender).toHaveBeenCalledWith(ID);
    // second click while it runs
    const again = await post(`/${ID}/render`);
    expect(again.status).toBe(409);
    expect((await json(again))["message"]).toMatch(/em andamento/);
    expect(startRender).toHaveBeenCalledTimes(1);
    expect((await json(await fetch(`${base}/${ID}/status`)))["render"]).toMatchObject({ state: "running" });
    expect((await json(await fetch(base)))["runs"][0].render.state).toBe("running");
    release();
    await vi.waitFor(async () => expect((await json(await fetch(`${base}/${ID}/status`)))["render"]).toMatchObject({ state: "ok", message: "Render concluído." }));
  });

  it("a render process that dies without writing anything is reported as failed, without raw output", async () => {
    await make(OTHER, { review: { status: "approved", at: "x", approvedAt: "y" } });
    const app = reviewApp({ root, startRender: async () => 1 });
    const server2 = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    try {
      const url = `http://127.0.0.1:${(server2.address() as AddressInfo).port}/api/review`;
      expect((await fetch(`${url}/${OTHER}/render`, { method: "POST", headers: JSON_HEADERS })).status).toBe(202);
      await vi.waitFor(async () => expect(await readRenderState(join(root, OTHER))).toMatchObject({ state: "failed", message: "O processo do render terminou com o código 1." }));
      const status = await json(await fetch(`${url}/${OTHER}/status`));
      expect(status["render"]).toMatchObject({ state: "failed" });
      expect(JSON.stringify(status)).not.toMatch(/AIza|sk-ant|token/i);
    } finally {
      server2.close();
    }
  });

  it("unknown run, invalid id, rendered and rejected runs", async () => {
    expect((await post(`/${OTHER}/approve`)).status).toBe(404);
    expect((await fetch(`${base}/${OTHER}/status`)).status).toBe(404);
    expect((await post(`/not-a-run/render`)).status).toBe(404);
    await make(ID, { review: { status: "approved", at: "x" }, render: { videoPath: "/v.mp4", durationSeconds: 1, width: 1, height: 1 } });
    expect((await post(`/${ID}/render`)).status).toBe(409);
    await make(ID, { review: { status: "approved", at: "x" }, rejection: { stage: "06-renderVideo", reason: "x" } });
    expect((await post(`/${ID}/render`)).status).toBe(409);
    expect((await post(`/${ID}/approve`)).status).toBe(409);
  });
});
