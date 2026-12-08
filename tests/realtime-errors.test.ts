import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { decode, encode } from "@msgpack/msgpack";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { CLOSE_CODE_MEANINGS, describeRealtimeFailure } from "../src/server/fishRealtime.ts";
import { createStarterServer } from "../src/server/index.ts";

describe("what the browser is told when Fish Audio refuses or ends a call", () => {
  it("names close code 4002 as the key's spend limit, as the Duplex API docs do", () => {
    expect(CLOSE_CODE_MEANINGS[4002]).toBe("api_key_spend_limit_exceeded");
    const message = describeRealtimeFailure({ type: "ws.closed", close_code: 4002, meaning: CLOSE_CODE_MEANINGS[4002] });
    expect(message).toContain("close code 4002");
    expect(message).toContain("spend limit");
  });

  it.each([
    { status: 401, says: "missing or invalid" },
    { status: 402, says: "API credit" },
    { status: 403, says: "realtime:write" },
    { status: 429, says: "Retry after 3 s" },
  ])("explains a refused upgrade with HTTP $status", ({ status, says }) => {
    const message = describeRealtimeFailure({ type: "ws.upgrade_refused", status, detail: "nope", retry_after: "3" });
    expect(message).toContain(`HTTP ${status}`);
    expect(message).toContain(says);
    expect(message).toContain("nope");
  });

  it("keeps the generic message for other refusals and says nothing for ordinary closes", () => {
    expect(describeRealtimeFailure({ type: "ws.upgrade_refused", status: 500, detail: "boom" })).toBe(
      "Fish Realtime refused WebSocket upgrade (HTTP 500): boom",
    );
    expect(describeRealtimeFailure({ type: "ws.closed", close_code: 1000 })).toBeNull();
    expect(describeRealtimeFailure({ type: "ws.closed", close_code: 1006 })).toBeNull();
    expect(describeRealtimeFailure({ type: "session.started" })).toBeNull();
  });
});

describe("the bridge sends call_error to the browser", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  /** A fake Fish endpoint and a starter server whose config.toml points at it. */
  async function setup(fish: WebSocketServer): Promise<number> {
    await new Promise<void>((resolve) => fish.once("listening", resolve));
    cleanups.push(() => new Promise<void>((resolve) => fish.close(() => resolve())));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "starter-errors-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const credentials = path.join(dir, "vertex.json");
    fs.writeFileSync(credentials, JSON.stringify({ project_id: "test" }));
    const configPath = path.join(dir, "config.toml");
    fs.writeFileSync(
      configPath,
      [
        "[fish_realtime]",
        `endpoint = "ws://127.0.0.1:${(fish.address() as AddressInfo).port}/v1/duplex/converse"`,
        'token = "test-key"',
        "[vertex_ai]",
        `credentials_path = ${JSON.stringify(credentials)}`,
        "[ambience]",
        "enabled = false",
      ].join("\n"),
    );

    const srv = await createStarterServer(configPath);
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
    return (srv.address() as AddressInfo).port;
  }

  /** Starts a call from a browser socket and resolves with the first call_error. */
  function firstCallError(port: number): Promise<string> {
    const browser = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    cleanups.push(() => browser.close());
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no call_error")), 5000);
      browser.on("open", () => browser.send(JSON.stringify({ type: "call.start", sample_rate: 24000 })));
      browser.on("message", (data, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
        if (msg.kind === "call_error") {
          clearTimeout(timer);
          resolve(String(msg.error));
        }
      });
      browser.on("error", reject);
    });
  }

  it("when Fish closes the session with 4002", async () => {
    const fish = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    fish.on("connection", (ws) => {
      ws.once("message", (data) => {
        expect((decode(data as Buffer) as Record<string, unknown>).type).toBe("session.start");
        ws.send(encode({ type: "session.started", session_id: "s", audio: { output_sample_rate: 24000 } }));
        setTimeout(() => ws.close(4002, "api_key_spend_limit_exceeded"), 50);
      });
    });
    const error = await firstCallError(await setup(fish));
    expect(error).toContain("close code 4002");
  });

  it.each([
    { status: 401, says: "missing or invalid" },
    { status: 402, says: "API credit" },
    { status: 403, says: "realtime:write" },
  ])("when Fish refuses the upgrade with HTTP $status", async ({ status, says }) => {
    const fish = new WebSocketServer({
      host: "127.0.0.1",
      port: 0,
      verifyClient: (info, callback) => {
        expect(info.req.headers.authorization).toBe("Bearer test-key");
        callback(false, status, "refused by test");
      },
    });
    const error = await firstCallError(await setup(fish));
    expect(error).toContain(`HTTP ${status}`);
    expect(error).toContain(says);
  });
});
