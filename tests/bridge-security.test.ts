import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type { ClientCommand, ServerMessage } from "../src/shared/types.ts";
import { createStarterServer } from "../src/server/index.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A fake Fish endpoint that records the Authorization header of each upgrade, then refuses it. */
async function fakeFish(): Promise<{ url: string; auth: Array<string | undefined> }> {
  const auth: Array<string | undefined> = [];
  const fish = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    verifyClient: (info, callback) => {
      auth.push(info.req.headers.authorization);
      callback(false, 401, "test refusal");
    },
  });
  await new Promise((resolve) => fish.once("listening", resolve));
  cleanups.push(() => new Promise<void>((resolve) => fish.close(() => resolve())));
  return { url: `ws://127.0.0.1:${(fish.address() as AddressInfo).port}/v1/duplex/converse`, auth };
}

/** A starter server with a Fish key for `fishUrl` and an OpenAI-compatible LLM that needs no key. */
async function starter(fishUrl: string): Promise<{ port: number }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "starter-security-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, "config.toml");
  fs.writeFileSync(
    configPath,
    [
      "[fish_realtime]",
      `endpoint = ${JSON.stringify(fishUrl)}`,
      'token = "config-fish-key"',
      "[openai]",
      'base_url = "http://127.0.0.1:9/v1"',
      "[ambience]",
      "enabled = false",
    ].join("\n"),
  );
  const srv = await createStarterServer(configPath);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  return { port: (srv.address() as AddressInfo).port };
}

/** Opens `/ws` with these headers: resolves with the open socket, or the HTTP status that refused it. */
function openWs(port: number, headers: Record<string, string>): Promise<WebSocket | number> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
  cleanups.push(() => ws.close());
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve(ws));
    ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
    ws.once("error", reject);
  });
}

const ping = (port: number, headers: Record<string, string>) =>
  fetch(`http://127.0.0.1:${port}/api/llm-ping`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ provider: "gemini" }),
  });

describe("requests from other sites' pages", () => {
  it("are refused on /ws and POST /api/*", async () => {
    const { port } = await starter("ws://127.0.0.1:9/v1/duplex/converse");
    const refused = await ping(port, { Origin: "https://evil.example" });
    expect(refused.status).toBe(403);
    expect(await openWs(port, { Origin: "https://evil.example" })).toBe(403);
    expect(await openWs(port, { Origin: "null" })).toBe(403);
    // Another port of the same host is another site too.
    expect(await openWs(port, { Origin: `http://127.0.0.1:${port + 1}` })).toBe(403);
  });

  it("are allowed with no Origin, from the same host, behind a proxy, and from the Vite dev server", async () => {
    const { port } = await starter("ws://127.0.0.1:9/v1/duplex/converse");
    // Gemini is not configured: 400, not 403.
    expect((await ping(port, {})).status).toBe(400);
    expect((await ping(port, { Origin: `http://127.0.0.1:${port}` })).status).toBe(400);
    expect((await ping(port, { Origin: "http://localhost:5173" })).status).toBe(400);

    expect(await openWs(port, {})).toBeInstanceOf(WebSocket);
    expect(await openWs(port, { Origin: `http://127.0.0.1:${port}` })).toBeInstanceOf(WebSocket);
    expect(await openWs(port, { Origin: "http://127.0.0.1:5173" })).toBeInstanceOf(WebSocket);
    expect(
      await openWs(port, { Origin: "https://demo.example.page", "X-Forwarded-Host": "demo.example.page" }),
    ).toBeInstanceOf(WebSocket);
  });
});

describe("the Fish credentials in config.toml", () => {
  /** Starts a call and resolves with the first call_error. */
  async function callError(port: number, cmd: ClientCommand): Promise<string> {
    const ws = await openWs(port, {});
    if (!(ws instanceof WebSocket)) throw new Error(`refused: ${ws}`);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no call_error")), 5000);
      ws.on("message", (data, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(data.toString("utf8")) as ServerMessage;
        if (msg.kind === "call_error") {
          clearTimeout(timer);
          resolve(msg.error);
        }
      });
      ws.send(JSON.stringify(cmd));
    });
  }

  it("go to the endpoint in config.toml, and never to another endpoint typed in the browser", async () => {
    const configured = await fakeFish();
    const other = await fakeFish();
    const { port } = await starter(configured.url);

    await callError(port, { type: "call.start", sample_rate: 24000 });
    await callError(port, { type: "call.start", sample_rate: 24000, endpoint: configured.url });
    expect(configured.auth).toEqual(["Bearer config-fish-key", "Bearer config-fish-key"]);

    const error = await callError(port, { type: "call.start", sample_rate: 24000, endpoint: other.url });
    expect(error).toContain("sent only to");
    expect(other.auth).toEqual([]);

    await callError(port, { type: "call.start", sample_rate: 24000, endpoint: other.url, token: "browser-token" });
    expect(other.auth).toEqual(["Bearer browser-token"]);
  });
});
