import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildAuthHeader, loadAndValidateConfig } from "../src/server/config.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function writeConfig(toml: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "starter-config-"));
  dirs.push(dir);
  const file = path.join(dir, "config.toml");
  fs.writeFileSync(file, toml);
  return file;
}

describe("config.toml", () => {
  it("parses the example as a bearer config that still needs the API key", () => {
    const { config, validation } = loadAndValidateConfig(path.resolve("config.example.toml"));
    expect(validation.configFileExists).toBe(true);
    expect(config.fish_realtime.auth_scheme).toBe("bearer");
    expect(config.fish_realtime.username).toBe("");
    expect(config.fish_realtime.password).toBe("");
    expect(validation.missingFields.some((f) => f.startsWith("fish_realtime.token"))).toBe(true);
  });

  it("still reads basic auth from older config files that set username and password", () => {
    const file = writeConfig(
      ['[fish_realtime]', 'auth_scheme = "basic"', 'token = ""', 'username = "gw"', 'password = "secret"'].join("\n"),
    );
    const { config, validation } = loadAndValidateConfig(file);
    expect(config.fish_realtime.auth_scheme).toBe("basic");
    expect(validation.missingFields.some((f) => f.startsWith("fish_realtime"))).toBe(false);
    expect(buildAuthHeader({ authScheme: "basic", username: "gw", password: "secret" })).toBe(
      `Basic ${Buffer.from("gw:secret").toString("base64")}`,
    );
    expect(buildAuthHeader({ authScheme: "bearer", token: " key " })).toBe("Bearer key");
  });
});
