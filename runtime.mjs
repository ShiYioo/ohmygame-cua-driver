// Zero-dependency auto-installer and managed daemon lifecycle for Cua Driver.
//
// Downloads the pinned official release into OhMyGame's `host.data` directory
// via `host.fetch` (inheriting proxy config), verifies SHA-256, extracts with
// pure Node (`untar` / `unzip`, zero symlinks, compatible with Node --permission),
// and starts a managed private daemon on macOS via `host.process` when using
// the plugin-managed CuaDriver.app bundle.

import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync, inflateRawSync } from "node:zlib";

export const CUA_VERSION = "0.76.7";
export const FAST_CURSOR_MOTION = Object.freeze({
  timing: "native",
  glide_duration_ms: 80,
  dwell_after_click_ms: 0,
});
const FAST_CURSOR_FLAGS = Object.freeze([
  "--glide-ms", String(FAST_CURSOR_MOTION.glide_duration_ms),
  "--dwell-ms", String(FAST_CURSOR_MOTION.dwell_after_click_ms),
]);
const QUIET_ENV = Object.freeze({ CUA_DRIVER_RS_TELEMETRY_ENABLED: "0", CUA_LOG: "error" });
const VERSION_FILE = "cua-version.txt";
const RELEASE_BASE = `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${CUA_VERSION}`;

export const RELEASE_ASSETS = Object.freeze({
  "darwin-arm64": {
    file: `cua-driver-rs-${CUA_VERSION}-darwin-arm64.tar.gz`,
    sha256: "9ac855b5a9d3f850b0f6d9c594a5b54aba282cfd920bfc4be61f3f4dd90148e2",
    format: "tgz",
    stripPrefix: `cua-driver-rs-${CUA_VERSION}-darwin-arm64/`,
    keepPrefix: "CuaDriver.app/",
  },
  "darwin-x64": {
    file: `cua-driver-rs-${CUA_VERSION}-darwin-x86_64.tar.gz`,
    sha256: "e55e58768c45b1293683157f97e30307466026c6755676a72128f41833ce0bbe",
    format: "tgz",
    stripPrefix: `cua-driver-rs-${CUA_VERSION}-darwin-x86_64/`,
    keepPrefix: "CuaDriver.app/",
  },
  "linux-x64": {
    file: `cua-driver-rs-${CUA_VERSION}-linux-x86_64-binary.tar.gz`,
    sha256: "6a6a4a4227b36a8e3e68f1ca7baa3fec38353622ec0d8b8694fbf74a9ef922f8",
    format: "tgz",
  },
  "linux-arm64": {
    file: `cua-driver-rs-${CUA_VERSION}-linux-arm64-binary.tar.gz`,
    sha256: "f50338aee93549956285210db69fb0b67dc26d95fe919cdb78deef0d2e2435ae",
    format: "tgz",
  },
  "win32-x64": {
    file: `cua-driver-rs-${CUA_VERSION}-windows-x86_64-binary.zip`,
    sha256: "56dd30a79899235662e46a2d4f7f01339921391a97fa405c92775e8c75546824",
    format: "zip",
  },
  "win32-arm64": {
    file: `cua-driver-rs-${CUA_VERSION}-windows-arm64-binary.zip`,
    sha256: "4f4c10d8b0b7ab237542d306a19e8d97627d11f911669931be2dfc21dc3e8069",
    format: "zip",
  },
});

export function assetForPlatform(platform = process.platform, arch = process.arch) {
  const asset = RELEASE_ASSETS[`${platform}-${arch}`];
  if (!asset) {
    throw new Error(`Auto-download does not support ${platform}-${arch} yet. Install cua-driver manually from https://cua.ai/docs/cua-driver.`);
  }
  return { ...asset, url: `${RELEASE_BASE}/${asset.file}` };
}

/** Pure-Node tar parser: regular files only, handling ustar prefixes, GNU long names, and PAX paths. */
export function untar(archive) {
  const files = [];
  let longName;
  let pax = {};
  for (let at = 0; at + 512 <= archive.length; ) {
    const header = archive.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, length) => header.subarray(start, start + length).toString("utf8").replace(/\0[\s\S]*$/, "");
    const mode = Number.parseInt(field(100, 8).trim() || "644", 8);
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    const type = String.fromCharCode(header[156]);
    const prefix = field(345, 155);
    const name = longName ?? pax.path ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    const body = archive.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = body.toString("utf8").replace(/\0[\s\S]*$/, "");
    } else if (type === "x") {
      pax = Object.fromEntries([...body.toString("utf8").matchAll(/^\d+ ([^=]+)=(.*)$/gm)].map((m) => [m[1], m[2]]));
    } else if (type === "g") {
      continue;
    } else {
      longName = undefined;
      pax = {};
      if (type === "0" || type === "\0") files.push({ name, body, executable: (mode & 0o111) !== 0 });
    }
  }
  return files;
}

/** Pure-Node zip parser supporting STORE (0) and DEFLATE (8) via Central Directory headers. */
export function unzip(archive) {
  const buf = Buffer.isBuffer(archive) ? archive : Buffer.from(archive);
  // Locate End of Central Directory (signature 0x06054b50) scanning backwards from the tail.
  let eocd = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Invalid zip archive: missing End of Central Directory record.");

  const entryCount = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const files = [];

  for (let i = 0; i < entryCount; i++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error("Invalid zip archive: corrupted Central Directory header.");
    }
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const extAttrs = buf.readUInt32LE(offset + 38);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
    offset += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) continue;
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid zip archive: missing local header for ${name}.`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);

    let body;
    if (method === 0) body = raw;
    else if (method === 8) body = inflateRawSync(raw);
    else throw new Error(`Unsupported zip compression method ${method} for ${name}.`);

    const unixMode = (extAttrs >>> 16) & 0xffff;
    files.push({ name, body, executable: (unixMode & 0o111) !== 0 });
  }
  return files;
}

/** Verifies archive SHA-256 and extracts selected files safely inside `destDir`. */
export async function unpackRelease(bytes, asset, destDir) {
  const actualSha = createHash("sha256").update(bytes).digest("hex");
  if (actualSha !== asset.sha256) {
    throw new Error(`Cua Driver download checksum mismatch (expected ${asset.sha256.slice(0, 12)}, got ${actualSha.slice(0, 12)}).`);
  }

  const entries = asset.format === "zip" ? unzip(bytes) : untar(gunzipSync(bytes));
  await rm(destDir, { recursive: true, force: true });
  await mkdir(destDir, { recursive: true });
  const rootPrefix = `${path.resolve(destDir)}${path.sep}`;
  let written = 0;

  for (const entry of entries) {
    let rel = entry.name.replace(/\\/g, "/").replace(/^\.\//, "");
    if (asset.stripPrefix) {
      if (!rel.startsWith(asset.stripPrefix)) continue;
      rel = rel.slice(asset.stripPrefix.length);
    }
    if (asset.keepPrefix && !rel.startsWith(asset.keepPrefix)) continue;
    if (!rel || rel.endsWith("/")) continue;

    const target = path.resolve(destDir, rel);
    if (!target.startsWith(rootPrefix)) {
      throw new Error(`Refusing archive entry outside target folder: ${entry.name}`);
    }
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, entry.body);
    if (process.platform !== "win32" && (entry.executable || rel.includes("/Contents/MacOS/") || rel === "cua-driver" || rel === "cua-cursor-theme")) {
      await chmod(target, 0o755);
    }
    written++;
  }

  if (written === 0) {
    throw new Error(`Cua Driver archive ${asset.file} contained no expected runtime files.`);
  }
  await writeFile(path.join(destDir, VERSION_FILE), `${CUA_VERSION}\n`);
}

async function downloadWithProgress(host, url) {
  const response = await host.fetch(url, host.signal ? { signal: host.signal } : undefined);
  if (!response.ok) {
    throw new Error(`Couldn't download Cua Driver ${CUA_VERSION} (HTTP ${response.status}). Check your network or proxy settings and try again.`);
  }
  const total = Number(response.headers.get("content-length")) || 0;
  if (!response.body?.getReader) {
    host.progress(`Downloading Cua Driver ${CUA_VERSION}…`, 0.25);
    return Buffer.from(await response.arrayBuffer());
  }
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  let lastPercent = -1;
  while (true) {
    host.signal?.throwIfAborted?.();
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
    received += value.byteLength;
    if (total > 0) {
      const pct = Math.min(99, Math.floor((received / total) * 100));
      if (pct >= lastPercent + 5) {
        lastPercent = pct;
        const mb = (received / 1024 / 1024).toFixed(1);
        const totalMb = (total / 1024 / 1024).toFixed(1);
        host.progress(`Downloading Cua Driver ${CUA_VERSION} (${mb}/${totalMb} MB, ${pct}%)…`, Math.min(0.85, (received / total) * 0.85));
      }
    }
  }
  return Buffer.concat(chunks, received);
}

let inflightPrepare;
let inflightServer;
let cachedServer;

/** Clears cached MCP server handle (on runtime upgrade or connection drop). */
export function invalidateMcpServer() {
  cachedServer = undefined;
}

/** Downloads and unpacks Cua Driver into `host.data/runtime` once (deduplicated across concurrent calls). */
export function prepareRuntime(host, { platform = process.platform, arch = process.arch } = {}) {
  inflightPrepare ??= (async () => {
    if (!host.data) throw new Error("Plugin data directory (host.data) is unavailable.");
    const asset = assetForPlatform(platform, arch);
    host.progress(`Downloading Cua Driver ${CUA_VERSION}…`, 0.05);
    const bytes = await downloadWithProgress(host, asset.url);
    host.progress(`Verifying SHA-256 and unpacking Cua Driver ${CUA_VERSION}…`, 0.9);
    const staging = path.join(host.data, `runtime-staging-${Date.now()}`);
    const runtimeDir = path.join(host.data, "runtime");
    try {
      await unpackRelease(bytes, asset, staging);
      invalidateMcpServer();
      await host.process?.stop("daemon").catch(() => {});
      await rm(runtimeDir, { recursive: true, force: true });
      await rename(staging, runtimeDir);
    } catch (cause) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw cause;
    }
    host.progress(`Cua Driver ${CUA_VERSION} is ready.`, 1);
    return { version: CUA_VERSION, file: asset.file, runtimeDir };
  })().finally(() => {
    inflightPrepare = undefined;
  });
  return inflightPrepare;
}

export function isManagedExecutable(host, executable) {
  if (!executable || !host.data) return false;
  const resolvedData = path.resolve(host.data);
  const resolvedExe = path.resolve(executable);
  return resolvedExe.startsWith(`${resolvedData}${path.sep}`);
}

/** Reads the pinned Cua Driver version stored in `host.data/runtime`, if any. */
export async function readManagedVersion(host) {
  if (!host.data) return undefined;
  try {
    return (await readFile(path.join(host.data, "runtime", VERSION_FILE), "utf8")).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** True when using the plugin-managed runtime and its version differs from `CUA_VERSION`. */
export async function isManagedOutdated(host, executable) {
  if (!isManagedExecutable(host, executable)) return false;
  return (await readManagedVersion(host)) !== CUA_VERSION;
}

/**
 * Resolves `cua-driver`, automatically downloading or upgrading `host.data/runtime`
 * whenever the plugin's pinned `CUA_VERSION` is missing or newer, ensures the
 * managed macOS daemon is running with snappy cursor timing, and deduplicates +
 * caches the resolved MCP server descriptor in-process.
 */
export function resolveMcpServer(host) {
  if (cachedServer) return Promise.resolve(cachedServer);
  inflightServer ??= (async () => {
    let executable = await host.which("cua-driver");
    if (!executable || (await isManagedOutdated(host, executable))) {
      await prepareRuntime(host);
      executable = await host.which("cua-driver");
      if (!executable) {
        throw new Error("Cua Driver finished downloading but wasn't resolved by host.which. Try again.");
      }
    }

    const managed = isManagedExecutable(host, executable);
    if (managed && process.platform === "darwin" && host.process) {
      const sockPath = path.join(host.data, "cua.sock");
      const existing = await host.process.get("daemon");
      if (!existing || existing.status !== "running") {
        host.progress("Starting background Cua Driver daemon…");
        await host.process.start("daemon", "cua-driver", ["serve", "--socket", sockPath, ...FAST_CURSOR_FLAGS], {
          env: QUIET_ENV,
          replace: true,
          ready: { pattern: "Cua Driver daemon listening on", timeoutMs: 30_000 },
        });
      }
      cachedServer = { program: "cua-driver", args: ["mcp", "--socket", sockPath], env: QUIET_ENV, timeoutMs: 60_000 };
      return cachedServer;
    }

    cachedServer = { program: "cua-driver", args: ["mcp"], env: QUIET_ENV, timeoutMs: 60_000 };
    return cachedServer;
  })().finally(() => {
    inflightServer = undefined;
  });
  return inflightServer;
}
