// On-demand worker start (WORKER_AUTOSTART): work calls start a local worker that isn't running.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

process.env.WORKER_URL = "http://127.0.0.1:7421";
process.env.WORKER_AUTOSTART = "true";

let client: typeof import("../src/worker-client.js");

beforeAll(async () => {
  client = await import("../src/worker-client.js");
});

afterEach(() => {
  vi.unstubAllGlobals();
  client.setWorkerLauncher(null);
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const refused = () => Promise.reject(new TypeError("fetch failed"));

/** A fake worker that is down until `launch()` runs, then answers every route. */
function fakeWorker() {
  const state = { up: false, launches: 0, clips: 0 };
  vi.stubGlobal("fetch", (url: string) => {
    if (!state.up) return refused();
    if (url.endsWith("/clips/transcribe")) state.clips++;
    return Promise.resolve(json(url.endsWith("/health") ? { ok: true } : { queued: true }));
  });
  client.setWorkerLauncher(() => {
    state.launches++;
    setTimeout(() => (state.up = true), 50);
  }, { waitMs: 3000 });
  return state;
}

describe("worker autostart", () => {
  it("is only for a local worker with WORKER_AUTOSTART on", () => {
    expect(client.canAutostart("http://127.0.0.1:7421", true)).toBe(true);
    expect(client.canAutostart("http://localhost:7421", true)).toBe(true);
    expect(client.canAutostart("http://[::1]:7421", true)).toBe(true);
    expect(client.canAutostart("http://gpu-box:7421", true)).toBe(false);
    expect(client.canAutostart("http://127.0.0.1:7421", false)).toBe(false);
  });

  it("starts the worker once for a burst of clips, then delivers them all", async () => {
    const state = fakeWorker();
    await Promise.all([1, 2, 3].map((n) => client.transcribeClip("/data/r", `audio/1/${n}.wav`, [], true)));
    expect(state.launches).toBe(1);
    expect(state.clips).toBe(3);
  });

  it("doesn't start it for a health check", async () => {
    const state = fakeWorker();
    await expect(client.workerHealth(500)).rejects.toThrow(/unreachable/);
    expect(state.launches).toBe(0);
  });

  it("gives up when the started worker never answers, and doesn't relaunch right away", async () => {
    let launches = 0;
    vi.stubGlobal("fetch", refused);
    client.setWorkerLauncher(() => launches++, { waitMs: 200 });
    expect(client.workerStartFailedAt()).toBeNull();
    await expect(client.transcribeClip("/data/r", "a.wav", [], true)).rejects.toThrow(/unreachable/);
    await expect(client.transcribeClip("/data/r", "b.wav", [], true)).rejects.toThrow(/unreachable/);
    expect(launches).toBe(1);
    // /status tells this failed start apart from an idle worker.
    expect(client.workerStartFailedAt()).toMatch(/^\d{4}-/);
  });

  it("leaves a running worker alone", async () => {
    let launches = 0;
    vi.stubGlobal("fetch", () => Promise.resolve(json({ ok: true })));
    client.setWorkerLauncher(() => launches++);
    expect(await client.ensureWorker()).toBe(true);
    expect(launches).toBe(0);
  });
});
