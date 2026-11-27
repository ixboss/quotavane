import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getAppPaths } from "../core/config.js";
import { DEFAULT_SERVE_HOST, DEFAULT_SERVE_PORT } from "../core/types.js";
import { isLoopbackHost } from "../serve/server.js";

const OPENCODE_SHIM_MARKER = "// Managed by QuotaVane (qvane install opencode)";
const SYSTEMD_UNIT_MARKER = "# Managed by QuotaVane (qvane install systemd)";

export interface InstallIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  runCommand?: (
    cmd: string,
    args: string[],
  ) => { status: number | null; stderr?: string };
}

export interface InstallOpenCodeOptions {
  io: InstallIo;
  pluginPath?: string;
}

export interface InstallSystemdOptions {
  io: InstallIo;
  host?: string;
  port?: number;
  allowLan?: boolean;
  allowReveal?: boolean;
  enable?: boolean;
  nodePath?: string;
  cliPath?: string;
}

export interface InstallResult {
  exitCode: number;
  targetPath?: string;
  backupPath?: string;
  unchanged?: boolean;
}

export function resolveUserConfigRoot(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim() !== "") {
    return path.resolve(env.XDG_CONFIG_HOME.trim());
  }
  const home =
    (env.HOME && env.HOME.trim() !== "" ? env.HOME.trim() : undefined) ??
    (platform === "win32" && env.USERPROFILE && env.USERPROFILE.trim() !== ""
      ? env.USERPROFILE.trim()
      : undefined) ??
    os.homedir();
  return path.join(path.resolve(home), ".config");
}

export function isTailscaleHost(host: string): boolean {
  const clean = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const ipv4 = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(clean);
  if (ipv4) {
    const b = Number(ipv4[1]);
    const c = Number(ipv4[2]);
    const d = Number(ipv4[3]);
    return b >= 64 && b <= 127 && c >= 0 && c <= 255 && d >= 0 && d <= 255;
  }
  return clean.startsWith("fd7a:115c:a1e0:");
}

function isValidHostToken(host: string): boolean {
  return host.length > 0 && /^[A-Za-z0-9._:\-\[\]]+$/.test(host);
}

function quoteSystemdArg(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) {
    return value;
  }
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function writeFileNonDestructive(
  targetPath: string,
  content: string,
  managedMarker: string,
  mode: number,
): { unchanged: boolean; backupPath?: string } {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });

  let backupPath: string | undefined;
  if (fs.existsSync(targetPath)) {
    const existing = fs.readFileSync(targetPath, "utf8");
    if (existing === content) {
      return { unchanged: true };
    }
    if (!existing.includes(managedMarker)) {
      backupPath = `${targetPath}.bak`;
      if (fs.existsSync(backupPath)) {
        backupPath = `${targetPath}.${Date.now()}.bak`;
      }
      fs.copyFileSync(targetPath, backupPath);
    }
  }

  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
    if (process.platform !== "win32") {
      fs.chmodSync(tmpPath, mode);
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }

  return { unchanged: false, backupPath };
}

export function resolveBuiltPluginPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../plugin/opencode.js");
}

export function resolveBuiltCliPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "./index.js");
}

export function renderOpenCodePluginShim(pluginAbsPath: string): string {
  const pluginUrl = pathToFileURL(path.resolve(pluginAbsPath)).href;
  return [
    OPENCODE_SHIM_MARKER,
    "// Read-only /quota TUI plugin — zero LLM context injection.",
    `import plugin from ${JSON.stringify(pluginUrl)};`,
    `export * from ${JSON.stringify(pluginUrl)};`,
    "export default plugin;",
    "",
  ].join("\n");
}

export function installOpenCodePlugin(
  opts: InstallOpenCodeOptions,
): InstallResult {
  const env = opts.io.env ?? process.env;
  const platform = opts.io.platform ?? process.platform;
  const configRoot = resolveUserConfigRoot(env, platform);
  const targetPath = path.join(configRoot, "opencode", "plugins", "quotavane.js");
  const pluginAbsPath = path.resolve(opts.pluginPath ?? resolveBuiltPluginPath());
  const content = renderOpenCodePluginShim(pluginAbsPath);

  const { unchanged, backupPath } = writeFileNonDestructive(
    targetPath,
    content,
    OPENCODE_SHIM_MARKER,
    0o644,
  );

  if (backupPath) {
    opts.io.stdout(`Backed up existing unmanaged file to: ${backupPath}`);
  }
  opts.io.stdout(
    unchanged
      ? `OpenCode 2 plugin shim is already up to date: ${targetPath}`
      : `Installed OpenCode 2 plugin shim: ${targetPath}`,
  );
  opts.io.stdout(`Target export: ${pluginAbsPath}`);
  opts.io.stdout(
    "Verify: restart OpenCode 2 and run /quota (or /quota all, /quota compact, /quota refresh).",
  );

  return { exitCode: 0, targetPath, backupPath, unchanged };
}

export function renderSystemdServiceUnit(params: {
  nodePath: string;
  cliPath: string;
  host: string;
  port: number;
  allowReveal: boolean;
  configDir: string;
  cacheDir: string;
}): string {
  const execParts = [
    quoteSystemdArg(params.nodePath),
    quoteSystemdArg(params.cliPath),
    "serve",
    "--host",
    params.host,
    "--port",
    String(params.port),
  ];
  if (!isLoopbackHost(params.host)) {
    execParts.push("--allow-lan");
  }
  if (params.allowReveal) {
    execParts.push("--allow-reveal");
  }

  const envFile = path.join(params.configDir, "serve.env");

  return [
    SYSTEMD_UNIT_MARKER,
    "# Secrets are read from 0600 config.json and optional 0600 serve.env (never embedded here).",
    "[Unit]",
    "Description=QuotaVane Read-Only Mobile Mini-PWA & Shortcut Server",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `EnvironmentFile=-${quoteSystemdArg(envFile)}`,
    `ExecStart=${execParts.join(" ")}`,
    "Restart=on-failure",
    "RestartSec=5",
    "UMask=0077",
    "NoNewPrivileges=yes",
    "PrivateTmp=yes",
    "ProtectSystem=strict",
    "ProtectControlGroups=yes",
    "ProtectKernelTunables=yes",
    "ProtectKernelModules=yes",
    "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX",
    "RestrictRealtime=yes",
    "RestrictSUIDSGID=yes",
    "LockPersonality=yes",
    `ReadOnlyPaths=${quoteSystemdArg(params.configDir)}`,
    `ReadWritePaths=${quoteSystemdArg(params.cacheDir)}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function installSystemdService(
  opts: InstallSystemdOptions,
): InstallResult {
  const env = opts.io.env ?? process.env;
  const platform = opts.io.platform ?? process.platform;
  const host = (opts.host ?? DEFAULT_SERVE_HOST).trim();
  const port = opts.port ?? DEFAULT_SERVE_PORT;
  const allowLan = Boolean(opts.allowLan);
  const allowReveal = Boolean(opts.allowReveal);
  const enable = Boolean(opts.enable);

  if (!isValidHostToken(host)) {
    opts.io.stderr(`Invalid --host value: "${host}".`);
    return { exitCode: 2 };
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    opts.io.stderr(
      `Invalid --port value: ${String(port)} (expected integer 1-65535).`,
    );
    return { exitCode: 2 };
  }
  if (!isLoopbackHost(host) && !isTailscaleHost(host) && !allowLan) {
    opts.io.stderr(
      `Security error: refusing to bind systemd service to "${host}" without --allow-lan. Use 127.0.0.1, a Tailscale 100.x IP, or pass --allow-lan explicitly.`,
    );
    return { exitCode: 2 };
  }

  const configRoot = resolveUserConfigRoot(env, platform);
  const targetPath = path.join(
    configRoot,
    "systemd",
    "user",
    "quotavane-serve.service",
  );
  const appPaths = getAppPaths(env, platform);
  const configDir =
    env.QVANE_CONFIG_DIR && env.QVANE_CONFIG_DIR.trim() !== ""
      ? appPaths.configDir
      : path.join(configRoot, "quotavane");
  const cacheDir =
    env.QVANE_CACHE_DIR && env.QVANE_CACHE_DIR.trim() !== ""
      ? appPaths.cacheDir
      : env.XDG_CACHE_HOME && env.XDG_CACHE_HOME.trim() !== ""
        ? path.join(path.resolve(env.XDG_CACHE_HOME.trim()), "quotavane")
        : path.join(
            path.resolve(
              (env.HOME && env.HOME.trim() !== "" ? env.HOME.trim() : undefined) ??
                os.homedir(),
            ),
            ".cache",
            "quotavane",
          );

  const content = renderSystemdServiceUnit({
    nodePath: opts.nodePath ?? process.execPath,
    cliPath: path.resolve(opts.cliPath ?? resolveBuiltCliPath()),
    host,
    port,
    allowReveal,
    configDir,
    cacheDir,
  });

  const { unchanged, backupPath } = writeFileNonDestructive(
    targetPath,
    content,
    SYSTEMD_UNIT_MARKER,
    0o644,
  );

  if (backupPath) {
    opts.io.stdout(`Backed up existing unmanaged unit to: ${backupPath}`);
  }
  opts.io.stdout(
    unchanged
      ? `Systemd user service is already up to date: ${targetPath}`
      : `Generated hardened systemd user service: ${targetPath}`,
  );
  opts.io.stdout(`Bind address: ${host}:${port}`);
  opts.io.stdout(
    `Secrets source: ${path.join(configDir, "config.json")} (0600) or optional ${path.join(configDir, "serve.env")} (0600)`,
  );

  if (enable) {
    const runCmd =
      opts.io.runCommand ??
      ((cmd: string, args: string[]) => {
        const res = spawnSync(cmd, args, { encoding: "utf8" });
        return { status: res.status, stderr: res.stderr };
      });
    const reload = runCmd("systemctl", ["--user", "daemon-reload"]);
    if (reload.status !== 0) {
      opts.io.stderr(
        `systemctl --user daemon-reload failed: ${(reload.stderr ?? "").trim() || `exit ${String(reload.status)}`}`,
      );
      return { exitCode: 2, targetPath, backupPath, unchanged };
    }
    const start = runCmd("systemctl", [
      "--user",
      "enable",
      "--now",
      "quotavane-serve.service",
    ]);
    if (start.status !== 0) {
      opts.io.stderr(
        `systemctl --user enable --now failed: ${(start.stderr ?? "").trim() || `exit ${String(start.status)}`}`,
      );
      return { exitCode: 2, targetPath, backupPath, unchanged };
    }
    opts.io.stdout("Enabled and started quotavane-serve.service via systemd.");
  } else {
    opts.io.stdout("Next step (systemd was NOT mutated):");
    opts.io.stdout(
      "  systemctl --user daemon-reload && systemctl --user enable --now quotavane-serve.service",
    );
  }

  return { exitCode: 0, targetPath, backupPath, unchanged };
}
