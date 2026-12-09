import os from "node:os";
import path from "node:path";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { expect, test } from "vitest";

import { HERMES_CLI } from "../shared/constants.js";
import { execute, resolveHermesCommand } from "./execute.js";
import { testEnvironment } from "./test.js";

async function writeFakeCli(
  tempDir: string,
  name: string,
  scripts: { posix: string; windows: string },
): Promise<string> {
  if (process.platform !== "win32") {
    const cliPath = path.join(tempDir, name);
    await writeFile(cliPath, scripts.posix, "utf8");
    await chmod(cliPath, 0o755);
    return cliPath;
  }

  const scriptPath = path.join(tempDir, `${name}.cjs`);
  const cliPath = path.join(tempDir, `${name}.cmd`);
  await writeFile(scriptPath, scripts.windows, "utf8");
  await writeFile(cliPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
  return cliPath;
}

test("resolveHermesCommand prefers hermesCommand over command", () => {
  expect(resolveHermesCommand({ hermesCommand: "hermes_maximus", command: "hermes_backup" }))
    .toBe("hermes_maximus");
});

test("resolveHermesCommand falls back to command before default hermes binary", () => {
  expect(resolveHermesCommand({ command: "hermes_maximus" })).toBe("hermes_maximus");
  expect(resolveHermesCommand({})).toBe(HERMES_CLI);
});

test("testEnvironment accepts config.command when hermesCommand is absent", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "hermes-command-resolution-"));
  const cliPath = await writeFakeCli(tempDir, "fake-hermes", {
    posix: "#!/bin/sh\necho fake-hermes 1.2.3\n",
    windows: "console.log('fake-hermes 1.2.3');\n",
  });

  try {
    const result = await testEnvironment({
      companyId: "company-test",
      adapterType: "hermes_local",
      config: {
        command: cliPath,
      },
    });

    expect(result.status).not.toBe("fail");
    expect(result.checks.some((check) => check.code === "hermes_cli_not_found")).toBe(false);
    expect(result.checks.some(
      (check) => check.code === "hermes_version" && check.message.includes("fake-hermes 1.2.3"),
    )).toBe(true);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("execute renders prompt API base from adapter env PAPERCLIP_API_URL", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "hermes-prompt-api-url-"));
  const argvPath = path.join(tempDir, "argv.txt");
  const originalApiUrl = process.env.PAPERCLIP_API_URL;
  const isWindows = process.platform === "win32";

  try {
    process.env.PAPERCLIP_API_URL = "https://public.example.com/api";
    let cliPath: string;
    let nodeOptions: string | undefined;
    if (isWindows) {
      const preloadPath = path.join(tempDir, "capture-argv.cjs");
      cliPath = process.execPath;
      nodeOptions = `--require=${preloadPath.replace(/\\/g, "/")}`;
      await writeFile(preloadPath, [
        'const fs = require("node:fs");',
        `fs.writeFileSync(${JSON.stringify(argvPath)}, process.argv.slice(1).join("\\n") + "\\n");`,
        'console.log("done\\n\\nsession_id: test-session");',
        "process.exit(0);",
        "",
      ].join("\n"), "utf8");
    } else {
      cliPath = await writeFakeCli(tempDir, "fake-hermes", {
        posix: [
          "#!/bin/sh",
          `printf '%s\\n' "$@" > ${JSON.stringify(argvPath)}`,
          "printf 'done\\n\\nsession_id: test-session\\n'",
          "",
        ].join("\n"),
        windows: "",
      });
    }

    await execute({
      runId: "run-test",
      agent: {
        id: "agent-test",
        name: "Hermes Test Agent",
        companyId: "company-test",
      },
      config: {
        hermesCommand: cliPath,
        env: {
          PAPERCLIP_API_URL: { type: "plain", value: "http://127.0.0.1:3101" },
          ...(nodeOptions ? { NODE_OPTIONS: nodeOptions } : {}),
        },
      },
      runtime: {},
      onLog: async () => {},
    } as any);

    const argv = await readFile(argvPath, "utf8");
    expect(argv).toContain("- API base: http://127.0.0.1:3101/api");
    expect(argv).not.toContain("https://public.example.com/api");
  } finally {
    if (originalApiUrl === undefined) {
      delete process.env.PAPERCLIP_API_URL;
    } else {
      process.env.PAPERCLIP_API_URL = originalApiUrl;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("managed connections probe the selected environment without falling back to host keys", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "hermes-managed-probe-"));
  try {
    const cliPath = await writeFakeCli(tempDir, "fake-hermes", {
      posix: '#!/bin/sh\n[ "$HERMES_HOME" = "' + tempDir + '" ] || exit 1\n[ "$OPENAI_API_KEY" = "selected-key" ] || exit 1\n[ "$ANTHROPIC_API_KEY" = "" ] || exit 1\n[ "$1" = "chat" ] || exit 1\necho hello\n',
      windows: [
        `if (process.env.HERMES_HOME !== ${JSON.stringify(tempDir)}) process.exit(1);`,
        'if (process.env.OPENAI_API_KEY !== "selected-key") process.exit(1);',
        'if ((process.env.ANTHROPIC_API_KEY ?? "") !== "") process.exit(1);',
        'if (process.argv[2] !== "chat") process.exit(1);',
        'console.log("hello");',
        "",
      ].join("\n"),
    });
    const config = { command: cliPath, managedAiRouting: true, model: "custom/model", provider: "auto", env: { HERMES_HOME: tempDir, OPENAI_API_KEY: "selected-key", ANTHROPIC_API_KEY: "" } };
    const passed = await testEnvironment({ companyId: "test", adapterType: "hermes_local", config });
    expect(passed.status).toBe("pass");
    expect(passed.checks[0]?.code).toBe("hermes_hello_probe_passed");
    const failed = await testEnvironment({ companyId: "test", adapterType: "hermes_local", config: { ...config, env: { ...config.env, OPENAI_API_KEY: "wrong-key" } } });
    expect(failed.status).toBe("fail");
    expect(failed.checks[0]?.code).toBe("hermes_hello_probe_failed");
    expect(JSON.stringify(failed)).not.toContain("wrong-key");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
