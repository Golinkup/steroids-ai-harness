#!/usr/bin/env node
// upgrade-advisor.mjs — Z5: `steroids doctor --upgrade`.
//
// Compares the installed harness version against the latest version published
// on npm and lists the behavior changes recorded in CHANGELOG.md between the
// two. Advisory only: it never installs, edits, or gates anything. Network
// access is limited to one registry metadata GET, and the version source is
// injectable so the advisor can run offline / in tests without the network.
// When the latest version cannot be determined the report says "unknown" —
// it never pretends the install is up to date.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stableStringify } from "../cli/json-output.mjs";

export const UPGRADE_SCHEMA = "steroids.upgrade.v1";
export const DEFAULT_PACKAGE = "steroids-ai-harness";
export const DEFAULT_REGISTRY = "https://registry.npmjs.org";
export const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** Strip a leading `v`/`V` and surrounding whitespace. */
export function normalizeVersion(version) {
  return String(version ?? "").trim().replace(/^v/i, "");
}

/** Parse a semver-ish version (x.y.z[-pre][+build]); null when invalid. */
export function parseVersion(version) {
  const raw = normalizeVersion(version);
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(raw);
  if (!m) return null;
  return {
    raw,
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split(".") : [],
    build: m[5] ?? null,
  };
}

function comparePrerelease(a, b) {
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1; // release > prerelease
  if (!b.length) return -1;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    if (a[i] === undefined) return -1;
    if (b[i] === undefined) return 1;
    const an = /^\d+$/.test(a[i]);
    const bn = /^\d+$/.test(b[i]);
    if (an && bn) {
      const d = Number(a[i]) - Number(b[i]);
      if (d !== 0) return d > 0 ? 1 : -1;
    } else if (an !== bn) {
      return an ? -1 : 1;
    } else if (a[i] !== b[i]) {
      return a[i] > b[i] ? 1 : -1;
    }
  }
  return 0;
}

/** Semver comparison: -1 when a<b, 0 when equal, 1 when a>b, null if invalid. */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  for (const key of ["major", "minor", "patch"]) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1;
  }
  return comparePrerelease(pa.prerelease, pb.prerelease);
}

function readJsonFile(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** Read VERSION and package.json, insisting they agree when both exist. */
export function readInstalledVersion({ root = DEFAULT_ROOT } = {}) {
  const versionFile = path.join(root, "VERSION");
  const packageFile = path.join(root, "package.json");
  const pkg = readJsonFile(packageFile);
  let versionRaw = null;
  let versionSource = null;
  try {
    const text = fs.readFileSync(versionFile, "utf8").trim();
    if (text) {
      versionRaw = text;
      versionSource = versionFile;
    }
  } catch { /* VERSION is optional when package.json is present */ }
  let packageRaw = null;
  if (pkg && typeof pkg.version === "string" && pkg.version.trim()) packageRaw = pkg.version.trim();
  const packageName = pkg && typeof pkg.name === "string" && pkg.name.trim() ? pkg.name.trim() : DEFAULT_PACKAGE;

  if (!versionRaw && !packageRaw) {
    return {
      ok: false,
      version: null,
      raw: null,
      source: null,
      packageName,
      versionFile,
      packageFile,
      error: `no version found (looked for ${versionFile} and version in ${packageFile})`,
    };
  }
  if (versionRaw && packageRaw && normalizeVersion(versionRaw) !== normalizeVersion(packageRaw)) {
    return {
      ok: false,
      version: null,
      raw: versionRaw,
      source: versionSource,
      packageName,
      versionFile,
      packageFile,
      error: `version mismatch: VERSION=${versionRaw} (${versionSource}) != package.json=${packageRaw}`,
    };
  }
  const raw = versionRaw ?? packageRaw;
  const version = normalizeVersion(raw);
  if (!parseVersion(version)) {
    return {
      ok: false,
      version: null,
      raw,
      source: versionRaw ? versionSource : packageFile,
      packageName,
      versionFile,
      packageFile,
      error: `invalid installed version: ${JSON.stringify(raw)}`,
    };
  }
  return {
    ok: true,
    version,
    raw,
    source: versionRaw ? versionSource : packageFile,
    packageName,
    versionFile,
    packageFile,
  };
}

/** Fetch `<registry>/<package>/latest`; never throws and never blocks network-free tests. */
export async function fetchLatestVersion({
  packageName = DEFAULT_PACKAGE,
  registry = DEFAULT_REGISTRY,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const base = String(registry || DEFAULT_REGISTRY).replace(/\/+$/, "");
  const url = `${base}/${encodeURIComponent(packageName)}/latest`;
  if (typeof fetchImpl !== "function") {
    return { ok: false, version: null, source: "npm-registry", url, error: "fetch is unavailable in this runtime" };
  }
  try {
    const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(Math.max(1, Number(timeoutMs) || DEFAULT_TIMEOUT_MS))
      : undefined;
    const res = await fetchImpl(url, {
      headers: { accept: "application/json" },
      ...(signal ? { signal } : {}),
    });
    if (!res || res.ok === false) {
      return {
        ok: false,
        version: null,
        source: "npm-registry",
        url,
        error: `npm registry returned HTTP ${res?.status ?? "error"}`,
      };
    }
    const body = await res.json();
    const version = normalizeVersion(body?.version);
    if (!version || !parseVersion(version)) {
      return { ok: false, version: null, source: "npm-registry", url, error: "npm registry response had no valid version" };
    }
    return { ok: true, version, source: "npm-registry", url, error: null };
  } catch (e) {
    return {
      ok: false,
      version: null,
      source: "npm-registry",
      url,
      error: `latest version unavailable: ${String(e?.message ?? e).slice(0, 160)}`,
    };
  }
}

function parseChangelogItem(rawText) {
  const text = rawText.replace(/\s+/g, " ").trim();
  const stripped = text.replace(/^[0-9a-f]{7,40}\s+/, "");
  const m = /^([A-Za-z][\w-]*)(?:\(([^)]+)\))?(!)?:\s+(.+)$/.exec(stripped);
  const breaking = Boolean(m?.[3]) || /BREAKING[ -]CHANGE/i.test(text);
  if (!m) {
    return { text, description: stripped, kind: "change", scope: null, breaking };
  }
  return {
    text,
    description: m[4].trim(),
    kind: m[1].toLowerCase(),
    scope: m[2] ? m[2].trim() : null,
    breaking,
  };
}

const HEADING_VERSION_RE = /^##\s+\[?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\]?(?:\s*[—–-]\s*(.*?))?\s*$/;

/** Parse CHANGELOG.md into versioned sections and normalized bullet items. */
export function parseChangelog(text) {
  const sections = [];
  const warnings = [];
  let current = null;
  let currentItem = null;
  const lines = String(text ?? "").split(/\r?\n/);
  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      currentItem = null;
      if (/^##\s+Unreleased\b/i.test(line)) {
        current = { version: null, date: null, unreleased: true, items: [] };
        sections.push(current);
        continue;
      }
      const m = HEADING_VERSION_RE.exec(line);
      if (!m) {
        current = null;
        continue;
      }
      const version = normalizeVersion(m[1]);
      if (sections.some((s) => s.version === version)) warnings.push(`duplicate CHANGELOG section for v${version}`);
      current = { version, date: m[2]?.trim() || null, unreleased: false, items: [] };
      sections.push(current);
      continue;
    }
    if (!current) continue;
    if (!line.trim()) {
      currentItem = null;
      continue;
    }
    const bullet = /^-\s+(.+)$/.exec(line);
    if (bullet) {
      currentItem = parseChangelogItem(bullet[1]);
      current.items.push(currentItem);
      continue;
    }
    if (currentItem && /^\s{2,}\S/.test(line)) {
      currentItem = parseChangelogItem(`${currentItem.text} ${line.trim()}`);
      current.items[current.items.length - 1] = currentItem;
    }
  }
  return { sections, warnings };
}

/** Behavior changes with installed < version <= latest, in upgrade order. */
export function changesBetween(changelog, installed, latest) {
  const parsed = typeof changelog === "string" ? parseChangelog(changelog) : changelog;
  const warnings = [...(parsed?.warnings ?? [])];
  const changes = [];
  const breaking = [];
  if (!parsed || !Array.isArray(parsed.sections)) {
    return { changes, breaking, warnings: ["CHANGELOG unavailable — behavior changes unknown"] };
  }
  const hasLatestSection = parsed.sections.some((s) => s.version === normalizeVersion(latest));
  for (const section of parsed.sections) {
    if (section.unreleased || !section.version) continue;
    const afterInstalled = compareVersions(section.version, installed);
    const atMostLatest = compareVersions(section.version, latest);
    if (afterInstalled == null || atMostLatest == null) continue;
    if (afterInstalled <= 0 || atMostLatest > 0) continue;
    changes.push(section);
    for (const item of section.items) {
      if (item.breaking) breaking.push({ version: section.version, text: item.text });
    }
  }
  changes.sort((a, b) => compareVersions(a.version, b.version) ?? 0);
  if (!hasLatestSection) warnings.push(`CHANGELOG has no section for latest v${normalizeVersion(latest)}`);
  if (changes.length === 0 && compareVersions(latest, installed) > 0) {
    warnings.push(`no CHANGELOG entries found for versions > ${normalizeVersion(installed)} and <= ${normalizeVersion(latest)}`);
  }
  return { changes, breaking, warnings };
}

async function resolveLatest({ latest, root, packageName, registry, fetchImpl, timeoutMs }) {
  if (latest && typeof latest === "object") {
    if (latest.ok === false) {
      return { ok: false, version: null, source: latest.source ?? "injected", url: latest.url ?? null, error: latest.error ?? "latest version unavailable" };
    }
    if (typeof latest.version === "string") {
      const version = normalizeVersion(latest.version);
      if (!parseVersion(version)) {
        return { ok: false, version: null, source: latest.source ?? "injected", url: latest.url ?? null, error: `invalid latest version: ${JSON.stringify(latest.version)}` };
      }
      return { ok: true, version, source: latest.source ?? "injected", url: latest.url ?? null, error: null };
    }
  }
  if (typeof latest === "string" && latest.trim()) {
    const version = normalizeVersion(latest);
    if (!parseVersion(version)) {
      return { ok: false, version: null, source: "injected", url: null, error: `invalid latest version: ${JSON.stringify(latest)}` };
    }
    return { ok: true, version, source: "injected", url: null, error: null };
  }
  let pkgName = packageName;
  if (!pkgName) {
    const pkg = readJsonFile(path.join(root, "package.json"));
    pkgName = pkg && typeof pkg.name === "string" && pkg.name.trim() ? pkg.name.trim() : DEFAULT_PACKAGE;
  }
  return fetchLatestVersion({ packageName: pkgName, registry, fetchImpl, timeoutMs });
}

function readChangelogText(root, changelogFile) {
  if (typeof changelogFile === "string" && changelogFile) {
    try {
      return { text: fs.readFileSync(changelogFile, "utf8"), file: changelogFile, error: null };
    } catch (e) {
      return { text: null, file: changelogFile, error: e?.code === "ENOENT" ? `changelog not found: ${changelogFile}` : String(e?.message ?? e) };
    }
  }
  const file = path.join(root, "CHANGELOG.md");
  try {
    return { text: fs.readFileSync(file, "utf8"), file, error: null };
  } catch (e) {
    return { text: null, file, error: e?.code === "ENOENT" ? `CHANGELOG.md not found at ${file}` : String(e?.message ?? e) };
  }
}

/** Build the upgrade report. Advisory: never edits files, never installs. */
export async function buildUpgradeReport({
  root = DEFAULT_ROOT,
  installed = null,
  latest = null,
  changelogText = null,
  changelogFile = null,
  packageName = null,
  registry = DEFAULT_REGISTRY,
  fetchImpl,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = () => new Date().toISOString(),
} = {}) {
  const checkedAt = now();
  let inst;
  if (installed != null) {
    if (typeof installed === "string") {
      const version = normalizeVersion(installed);
      if (!parseVersion(version)) {
        return {
          schema_version: UPGRADE_SCHEMA,
          command: "upgrade-advisor",
          advisory: true,
          status: "unknown",
          exitCode: 1,
          installed: null,
          installed_raw: installed,
          latest: null,
          updateAvailable: null,
          upToDate: null,
          major: false,
          packageName: packageName || DEFAULT_PACKAGE,
          latestSource: null,
          error: `invalid installed version: ${JSON.stringify(installed)}`,
          advisories: [],
          breaking: [],
          changes: [],
          commands: [],
          checkedAt,
        };
      }
      inst = { ok: true, version, raw: installed, source: "injected", packageName: packageName || DEFAULT_PACKAGE };
    } else if (typeof installed === "object" && installed.version) {
      const version = normalizeVersion(installed.version);
      const valid = Boolean(parseVersion(version));
      inst = {
        ok: valid,
        version: valid ? version : null,
        raw: installed.version,
        source: installed.source ?? "injected",
        packageName: packageName || installed.packageName || DEFAULT_PACKAGE,
        error: valid ? undefined : `invalid installed version: ${JSON.stringify(installed.version)}`,
      };
    } else {
      inst = { ok: false, version: null, raw: null, error: "invalid installed version", packageName: packageName || DEFAULT_PACKAGE };
    }
  } else {
    inst = readInstalledVersion({ root });
  }
  const pkgName = packageName || inst.packageName || DEFAULT_PACKAGE;

  const base = {
    schema_version: UPGRADE_SCHEMA,
    command: "upgrade-advisor",
    advisory: true,
    packageName: pkgName,
    installed_raw: inst.raw ?? null,
    installedSource: inst.source ?? null,
    checkedAt,
  };
  const unknown = (error, latestSource = null, advisories = []) => ({
    ...base,
    status: "unknown",
    exitCode: 1,
    installed: inst.version ?? null,
    latest: null,
    updateAvailable: null,
    upToDate: null,
    major: false,
    latestSource,
    error,
    advisories,
    breaking: [],
    changes: [],
    commands: [],
  });

  if (!inst.ok) return unknown(inst.error || "installed version unavailable");

  const lat = await resolveLatest({ latest, root, packageName: pkgName, registry, fetchImpl, timeoutMs });
  if (!lat.ok) return unknown(lat.error || "latest version unavailable", lat.source ?? null, []);
  if (!parseVersion(lat.version)) return unknown(`invalid latest version: ${JSON.stringify(lat.version)}`, lat.source ?? null, []);

  const cmp = compareVersions(lat.version, inst.version);
  const upgradeNeeded = cmp > 0;
  const status = upgradeNeeded ? "update-available" : cmp === 0 ? "up-to-date" : "ahead";
  const advisories = [];
  let changes = [];
  let breaking = [];
  if (upgradeNeeded) {
    let cl = null;
    if (typeof changelogText === "string") {
      cl = parseChangelog(changelogText);
    } else {
      const loaded = readChangelogText(root, changelogFile);
      if (loaded.error) advisories.push(loaded.error);
      else cl = parseChangelog(loaded.text);
    }
    if (cl) {
      const diff = changesBetween(cl, inst.version, lat.version);
      changes = diff.changes;
      breaking = diff.breaking;
      advisories.push(...diff.warnings);
    }
  }
  if (status === "ahead") {
    advisories.push(`installed v${inst.version} is ahead of npm latest v${lat.version}`);
  }
  const commands = upgradeNeeded ? [`npm install -g ${pkgName}@latest`] : [];
  return {
    ...base,
    status,
    exitCode: 0,
    installed: inst.version,
    latest: lat.version,
    updateAvailable: upgradeNeeded,
    upToDate: cmp === 0,
    ahead: cmp < 0,
    major: upgradeNeeded && (parseVersion(lat.version).major > parseVersion(inst.version).major),
    latestSource: lat.source ?? null,
    registryUrl: lat.url ?? null,
    error: null,
    advisories,
    breaking,
    changes,
    commands,
  };
}

/** Human-readable advisory output. */
export function formatUpgradeText(report) {
  const lines = [];
  const headline = report.status === "update-available"
    ? `update available: v${report.installed} → v${report.latest}`
    : report.status === "up-to-date"
      ? `up to date: v${report.installed}`
      : report.status === "ahead"
        ? `ahead of npm: installed v${report.installed}, npm latest v${report.latest}`
        : `latest version unknown (installed ${report.installed ? `v${report.installed}` : "unknown"})`;
  lines.push(`upgrade-advisor: ${headline}`);
  if (report.error) lines.push(`- error: ${report.error}`);
  if (report.major) lines.push("- major version upgrade: review breaking changes before updating");
  for (const cmd of report.commands ?? []) lines.push(`- update: ${cmd}`);
  for (const b of report.breaking ?? []) lines.push(`- BREAKING (v${b.version}): ${b.text}`);
  if ((report.changes ?? []).length) {
    lines.push("changes:");
    for (const section of report.changes) {
      lines.push(`  v${section.version}${section.date ? ` (${section.date})` : ""}:`);
      if (!section.items.length) lines.push("    (no entries)");
      for (const item of section.items) {
        lines.push(`    - ${item.breaking ? "BREAKING: " : ""}${item.text}`);
      }
    }
  }
  for (const note of report.advisories ?? []) lines.push(`- advisory: ${note}`);
  lines.push("- advisory only: nothing was installed or modified");
  return lines.join("\n");
}

/** CLI: `node harness/core/upgrade-advisor.mjs [--root d] [--latest v] [--installed v] [--json]`. */
export async function upgradeCli(argv = process.argv.slice(2)) {
  const flags = { json: false, root: DEFAULT_ROOT, latest: null, installed: null, registry: DEFAULT_REGISTRY, changelog: null };
  let expect = null;
  for (const arg of argv) {
    if (expect) {
      flags[expect] = arg;
      expect = null;
      continue;
    }
    if (arg === "--json") flags.json = true;
    else if (arg === "--root" || arg === "--latest" || arg === "--installed" || arg === "--registry" || arg === "--changelog") {
      expect = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    } else {
      console.error(`upgrade-advisor: unknown argument ${arg}`);
      console.error("usage: upgrade-advisor.mjs [--root <dir>] [--latest <version>] [--installed <version>] [--changelog <file>] [--registry <url>] [--json]");
      return 64;
    }
  }
  if (expect) {
    console.error(`upgrade-advisor: --${expect} requires a value`);
    return 64;
  }
  const report = await buildUpgradeReport({
    root: path.resolve(flags.root),
    installed: flags.installed,
    latest: flags.latest,
    changelogFile: flags.changelog,
    registry: flags.registry,
  });
  console.log(flags.json ? stableStringify(report) : formatUpgradeText(report));
  return report.exitCode;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const code = await upgradeCli();
  process.exit(code);
}
