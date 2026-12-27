// done-web-checks.test.mjs — ROADMAP E6 (multi-page crawl assert) + E7 (cookie/auth
// via Playwright storage_state) for web + http checks. Real local servers, real
// checks; browser parts run only where playwright exists (skipped, never faked).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import { spawnSync } from "node:child_process";

process.env.STEROIDS_DISABLE_BROWSER = "1"; // http checks never need a browser; hermeticity

const { verifyContract } = await import("../harness/done/verify.mjs");
const { normalize } = await import("../harness/done/contract.mjs");

const dirs = [];
const tmp = (files = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "steroids-webchk-"));
  dirs.push(dir);
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), body);
  return dir;
};
const serve = (handler, port) => new Promise((resolve, reject) => {
  const srv = http.createServer(handler);
  srv.once("error", reject);
  srv.listen(port, "127.0.0.1", () => resolve(srv));
});
const closeSrv = (srv) => { srv.close(); srv.closeAllConnections?.(); }; // keep-alive sockets must not outlive the test
const html = (body, status = 200) => ({ status, headers: { "content-type": "text/html" }, body: `<html><body>${body}</body></html>` });
const hasBrowser = (() => {
  const r = spawnSync(process.execPath, ["-e", "require('playwright')"], { env: { ...process.env, STEROIDS_DISABLE_BROWSER: "" } });
  return r.status === 0;
})();
test.after(() => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ } } });

// ─── E6: multi-page crawl assert (normalize) ───

test("normalize: web `paths` / `assert.paths` entries are validated", () => {
  const errs = (checks) => normalize({ checks }).errors.join(" | ");
  const web = (extra) => [{ id: "w", type: "web", url: "http://x", ...extra }];
  assert.match(errs(web({ paths: [] })), /non-empty array/);
  assert.match(errs(web({ paths: [""] })), /non-empty path/);
  assert.match(errs(web({ paths: [42] })), /path string/);
  assert.match(errs(web({ paths: [{ status: 200 }] })), /path/);
  assert.match(errs(web({ paths: [{ path: "/x", status: "200" }] })), /integer/);
  assert.match(errs(web({ assert: { paths: [] } })), /non-empty array/);
  const ok = normalize({ checks: web({ paths: ["/", "/checkout", { path: "/404-page", status: 404 }] }) });
  assert.equal(ok.ok, true, ok.errors.join(" | "));
  assert.deepEqual(ok.contract.checks[0].paths.length, 3);
});

// ─── E6: multi-page crawl assert (real browser) ───

test("web check (real browser): one check crawls paths[] with per-page asserts and screenshots",
  { skip: !hasBrowser && "playwright not installed" }, async () => {
    delete process.env.STEROIDS_DISABLE_BROWSER;
    const routes = {
      "/": html("<h1>Home</h1>"),
      "/checkout": html("<h1>Checkout</h1>"),
      "/404-page": html("<h1>Not found here</h1>", 404),
    };
    const srv = await serve((q, r) => {
      const page = routes[q.url];
      if (!page) { r.statusCode = 404; r.end("<html><body>no such route</body></html>"); return; }
      r.statusCode = page.status; r.end(page.body);
    }, 4394);
    try {
      const dir = tmp();
      const check = {
        id: "crawl", type: "web", url: "http://127.0.0.1:4394", timeout_s: 60, ready_timeout_s: 15,
        paths: ["/", "/checkout", { path: "/404-page", status: 404, text_contains: "Not found here" }],
      };
      const good = (await verifyContract({ checks: [check] }, dir)).results[0];
      assert.equal(good.status, "pass", good.detail);
      assert.match(good.detail, /3 pages crawled/);
      assert.equal(good.evidence.pages.length, 3, "one screenshot per path");
      assert.deepEqual(good.evidence.pages.map((p) => p.path), ["/", "/checkout", "/404-page"]);
      for (const p of good.evidence.pages) {
        assert.ok(fs.existsSync(path.join(dir, p.file)), `screenshot for ${p.path} exists`);
        assert.match(p.sha256, /^[0-9a-f]{64}$/);
      }
      // a wrong per-page expectation fails, named by path
      const bad = (await verifyContract({ checks: [{ ...check, paths: ["/", { path: "/checkout", status: 201 }] }] }, dir)).results[0];
      assert.equal(bad.status, "fail");
      assert.match(bad.detail, /\/checkout: HTTP 200 \(expected 201\)/);
      // assert.paths form works too (single page)
      const viaAssert = (await verifyContract({ checks: [{ id: "crawl", type: "web", url: "http://127.0.0.1:4394", timeout_s: 60, ready_timeout_s: 15, assert: { paths: ["/"] } }] }, dir)).results[0];
      assert.equal(viaAssert.status, "pass", viaAssert.detail);
      assert.equal(viaAssert.evidence.pages.length, 1);
    } finally {
      process.env.STEROIDS_DISABLE_BROWSER = "1";
      closeSrv(srv);
    }
  });

// ─── E7: cookie/auth in http checks (no browser) ───

const authServer = (port) => serve((q, r) => {
  const ok = String(q.headers.cookie || "").includes("session=secret");
  r.statusCode = ok ? 200 : 401;
  r.setHeader("content-type", "application/json");
  r.end(JSON.stringify(ok ? { ok: true } : { error: "unauthorized" }));
}, port);

const storageState = (cookie) => JSON.stringify({ cookies: [{ name: "session", value: "secret", domain: "127.0.0.1", path: "/", ...cookie }], origins: [] });

test("http check: auth.storage_state sends the session cookie; without it the check fails", async () => {
  const srv = await authServer(4393);
  try {
    const dir = tmp({ "auth.json": storageState({}) });
    const check = {
      id: "api", type: "http", url: "http://127.0.0.1:4393/api", timeout_s: 10, ready_timeout_s: 15,
      auth: { storage_state: "auth.json" }, assert: { status: 200, body_contains: '"ok"' },
    };
    const good = (await verifyContract({ checks: [check] }, dir)).results[0];
    assert.equal(good.status, "pass", good.detail);
    assert.equal(good.evidence.http_status, 200);
    const anon = (await verifyContract({ checks: [{ ...check, auth: undefined }] }, dir)).results[0];
    assert.equal(anon.status, "fail");
    assert.match(anon.detail, /HTTP 401/);
  } finally { closeSrv(srv); }
});

test("http check: broken or mismatched storage_state fails loudly, never passes anonymously", async () => {
  const srv = await authServer(4393);
  try {
    const mk = (files, check) => {
      const dir = tmp(files);
      return verifyContract({ checks: [{ id: "api", type: "http", url: "http://127.0.0.1:4393/api", timeout_s: 10, ready_timeout_s: 15, ...check }] }, dir).then((r) => r.results[0]);
    };
    const missing = await mk({}, { auth: { storage_state: "auth.json" } });
    assert.equal(missing.status, "fail");
    assert.match(missing.detail, /storage_state not found/);
    const broken = await mk({ "auth.json": "{ not json" }, { auth: { storage_state: "auth.json" } });
    assert.equal(broken.status, "fail");
    assert.match(broken.detail, /not valid JSON/);
    const expired = await mk({ "auth.json": storageState({ expires: Math.floor(Date.now() / 1000) - 3600 }) }, { auth: { storage_state: "auth.json" }, assert: { status: 200 } });
    assert.equal(expired.status, "fail", "an expired cookie must not authenticate");
    assert.match(expired.detail, /HTTP 401/);
    const wrongDomain = await mk({ "auth.json": storageState({ domain: "example.com" }) }, { auth: { storage_state: "auth.json" }, assert: { status: 200 } });
    assert.equal(wrongDomain.status, "fail", "a cookie for another domain must not be sent");
    assert.match(wrongDomain.detail, /HTTP 401/);
    const secureOnly = await mk({ "auth.json": storageState({ secure: true }) }, { auth: { storage_state: "auth.json" }, assert: { status: 200 } });
    assert.equal(secureOnly.status, "fail", "a secure cookie must not ride an http:// URL");
  } finally { closeSrv(srv); }
});

test("normalize: auth is validated on web/http/visual checks and ignored elsewhere", () => {
  const errs = (checks) => normalize({ checks }).errors.join(" | ");
  assert.match(errs([{ id: "h", type: "http", url: "http://x", auth: "nope" }]), /auth.*object/);
  assert.match(errs([{ id: "h", type: "http", url: "http://x", auth: { storage_state: "" } }]), /storage_state/);
  assert.match(errs([{ id: "w", type: "web", url: "http://x", auth: { storage_state: 42 } }]), /storage_state/);
  assert.match(errs([{ id: "v", type: "visual", baseline: "b.png", current: "c.png", auth: [] }]), /auth.*object/);
  assert.equal(normalize({ checks: [{ id: "h", type: "http", url: "http://x", auth: { storage_state: "auth.json" } }] }).ok, true);
  assert.equal(normalize({ checks: [{ id: "f", type: "file", path: "a", auth: "ignored" }] }).ok, true, "non-web types do not grow auth rules");
});

// ─── E7: cookie/auth in web checks (real browser) ───

test("web check (real browser): storage_state authenticates the page; anonymous fails",
  { skip: !hasBrowser && "playwright not installed" }, async () => {
    delete process.env.STEROIDS_DISABLE_BROWSER;
    const srv = await serve((q, r) => {
      const ok = String(q.headers.cookie || "").includes("session=secret");
      r.setHeader("content-type", "text/html");
      r.end(`<html><body><h1>${ok ? "Welcome back" : "Please log in"}</h1></body></html>`);
    }, 4395);
    try {
      const dir = tmp({ "auth.json": storageState({}) });
      const check = {
        id: "member", type: "web", url: "http://127.0.0.1:4395", timeout_s: 60, ready_timeout_s: 15,
        auth: { storage_state: "auth.json" }, assert: { text_contains: "Welcome back" },
      };
      const good = (await verifyContract({ checks: [check] }, dir)).results[0];
      assert.equal(good.status, "pass", good.detail);
      const anon = (await verifyContract({ checks: [{ ...check, auth: undefined }] }, dir)).results[0];
      assert.equal(anon.status, "fail");
      assert.match(anon.detail, /missing "Welcome back"/);
      const missing = (await verifyContract({ checks: [{ ...check, auth: { storage_state: "gone.json" } }] }, tmp())).results[0];
      assert.equal(missing.status, "fail");
      assert.match(missing.detail, /storage_state not found/);
    } finally {
      process.env.STEROIDS_DISABLE_BROWSER = "1";
      closeSrv(srv);
    }
  });