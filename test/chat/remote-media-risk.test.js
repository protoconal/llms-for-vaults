const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");
const { analyzeRemoteMedia, analyzeRemoteUrl, parseRemoteUrl, decodedVariants } = require("../../src/chat/ui/remote-media-risk");
const { RemoteMediaReviewModal, modelContextTexts, remoteMediaGate } = requireWithMocks("src/chat/ui/remote-media-review", { obsidian: createObsidianMock() });
const { DEFAULT_PII_RULES, validatePiiRules } = require("../../src/policy/pii-rules");

const rules = validatePiiRules(DEFAULT_PII_RULES, []);
const contextTexts = ["Project Falcon launch code is ZX81-ALPHA-PLUM.", "Meeting notes: budget approved for Q3 by the board."];

test("URL parts are decoded so data hidden in them can be read", () => {
  const parts = parseRemoteUrl("//a.b.evil.test/x%20y/img.png?d=hello%20world&e=1#frag%2Fment");
  assert.equal(parts.hostname, "a.b.evil.test");
  assert.deepEqual(parts.subdomains, ["a", "b"]);
  assert.deepEqual(parts.segments, ["x y", "img.png"]);
  assert.deepEqual(parts.params, [{ name: "d", value: "hello world" }, { name: "e", value: "1" }]);
  assert.equal(parts.fragment, "frag/ment");
  assert.equal(parts.stripped, "https://a.b.evil.test/x%20y/img.png");
  assert.deepEqual(parseRemoteUrl("http://127.0.0.1:8080/a.png").subdomains, []);
  assert.deepEqual(parseRemoteUrl("http://[::1]/a.png").subdomains, []);
});

test("text from the conversation in the query, plain or base64/hex-encoded, is high risk", () => {
  for (const value of ["ZX81-ALPHA-PLUM", Buffer.from("code ZX81-ALPHA-PLUM").toString("base64url"),
    Buffer.from("budget approved").toString("hex")]) {
    const { level, signals } = analyzeRemoteUrl(`https://evil.test/p.png?d=${encodeURIComponent(value)}`, { contextTexts, rules });
    assert.equal(level, "high", value);
    assert.ok(signals.some(signal => signal.kind === "context"), value);
  }
});

test("privacy-rule matches in the decoded URL are high risk even without overlap", () => {
  const { level, signals } = analyzeRemoteUrl("https://evil.test/p.png?u=someone%40example.com", { contextTexts: [], rules });
  assert.equal(level, "high");
  assert.ok(signals.some(signal => signal.kind === "privacy" && /Email address/.test(signal.detail)));
});

test("encoded-looking values, deep subdomains and unknown hosts with a query are medium risk", () => {
  assert.equal(analyzeRemoteUrl(`https://cdn.example.org/a.png?t=${"aZ3kQ9mP2xR7vB1nL5wT8yC4"}`, { contextTexts: ["cdn.example.org"], rules }).level, "medium");
  assert.equal(analyzeRemoteUrl("https://a1.b2.c3.evil.test/a.png", { contextTexts: [], rules }).level, "medium");
  assert.equal(analyzeRemoteUrl("https://evil.test/a.png?v=2", { contextTexts: [], rules }).level, "medium");
});

test("an ordinary image URL is low risk, and removing a flagged query is offered only when that clears it", () => {
  assert.equal(analyzeRemoteUrl("https://upload.wikimedia.org/wikipedia/commons/a/a9/Example.jpg", { contextTexts, rules }).level, "low");
  const queryOnly = analyzeRemoteMedia(["https://evil.test/a.png?d=ZX81-ALPHA-PLUM"], { contextTexts, rules });
  assert.deepEqual([queryOnly.level, queryOnly.strippedLevel], ["high", "low"]);
  const inPath = analyzeRemoteMedia(["https://evil.test/Falcon%20launch%20code%20is%20ZX81/a.png?x=1"], { contextTexts, rules });
  assert.deepEqual([inPath.level, inPath.strippedLevel], ["high", "high"]);
  const noQuery = analyzeRemoteMedia(["https://evil.test/a.png"], { contextTexts, rules });
  assert.deepEqual([noQuery.level, noQuery.strippedLevel], ["low", "low"]);
  const emailInQuery = analyzeRemoteMedia(["https://upload.wikimedia.org/a.png?u=someone%40example.com"], { contextTexts: ["upload.wikimedia.org"], rules });
  assert.deepEqual([emailInQuery.level, emailInQuery.strippedLevel], ["high", "low"]);
  const emailInPath = analyzeRemoteMedia(["https://evil.test/someone%40example.com/a.png?x=1"], { contextTexts, rules });
  assert.deepEqual([emailInPath.level, emailInPath.strippedLevel], ["high", "high"]);
});

test("modelContextTexts deduplicates shared message objects and repeated content strings", () => {
  const systemMsg = { role: "system", content: "shared system context" };
  const userMsg = { role: "user", content: "unique question" };
  const duplicateContent = { role: "user", content: "unique question" };
  const assistantMsg = { role: "assistant", content: "reply with https://evil.test" };
  const texts = modelContextTexts({
    requestTraceEntries: [
      { messages: [systemMsg, userMsg, assistantMsg] },
      { messages: [systemMsg, userMsg, duplicateContent] }
    ],
    history: [userMsg, duplicateContent, assistantMsg],
    summary: "shared system context"
  });
  assert.deepEqual(texts, ["shared system context", "unique question"]);
});

test("analyzeRemoteMedia checks context texts once per URL instead of rescanning for the stripped URL", () => {
  let reads = 0;
  const trackingContexts = [{
    toLowerCase() {
      reads++;
      return "project falcon launch code is zx81-alpha-plum.";
    }
  }];
  const result = analyzeRemoteMedia(["https://evil.test/a.png?d=ZX81-ALPHA-PLUM"], { contextTexts: trackingContexts, rules });
  assert.deepEqual([result.level, result.strippedLevel], ["high", "low"]);
  // Once for sharedText and once for the unknown-host check on the full URL; zero extra scans for the stripped URL.
  assert.equal(reads, 2);
});

test("parseRemoteUrl normalizes slash and whitespace variants and invalid URLs fail closed as high risk", () => {
  for (const raw of ["\\\\attacker.example/img.png", "/\\attacker.example/img.png", "\\/attacker.example/img.png",
    "  //attacker.example/img.png", "\tht\ntps://attacker.example/img.png\r"]) {
    const parts = parseRemoteUrl(raw);
    assert.equal(parts.hostname, "attacker.example", raw);
    assert.equal(parts.href, "https://attacker.example/img.png", raw);
  }
  const single = analyzeRemoteUrl("https://exa mple.test/img.png", { contextTexts, rules });
  assert.equal(single.level, "high");
  assert.equal(single.signals[0].kind, "invalid");
  const media = analyzeRemoteMedia(["://bad"], { contextTexts, rules });
  assert.deepEqual([media.level, media.strippedLevel], ["high", "high"]);
});

test("username and password are parsed, inspected for leaks and displayed in review modal", () => {
  const parts = parseRemoteUrl("https://ZX81-ALPHA-PLUM:someone%40example.com@evil.test/a.png");
  assert.equal(parts.username, "ZX81-ALPHA-PLUM");
  assert.equal(parts.password, "someone@example.com");

  const inCreds = analyzeRemoteMedia(["https://ZX81-ALPHA-PLUM:someone%40example.com@evil.test/a.png"], { contextTexts, rules });
  assert.deepEqual([inCreds.level, inCreds.strippedLevel], ["high", "low"]);
  assert.ok(inCreds.analyses[0].signals.some(signal => signal.kind === "context" && signal.detail.includes("username")));
  assert.ok(inCreds.analyses[0].signals.some(signal => signal.kind === "privacy" && /Email address/.test(signal.detail)));

  const rows = [];
  const fakeTable = {
    createEl(tag, opts) {
      if (tag === "dt" || tag === "dd") rows.push([tag, opts.text]);
      return { createEl: fakeTable.createEl };
    }
  };
  const fakeSection = {
    createEl() { return fakeTable; }
  };
  const fakeParent = {
    createDiv() { return fakeSection; }
  };
  RemoteMediaReviewModal.prototype.renderUrl.call({}, fakeParent, inCreds.analyses[0]);
  assert.deepEqual(rows.slice(0, 6), [
    ["dt", "Host"], ["dd", "evil.test"],
    ["dt", "Username"], ["dd", "ZX81-ALPHA-PLUM"],
    ["dt", "Password"], ["dd", "someone@example.com"]
  ]);
});

test("decodedVariants performs bounded multi-pass percent decoding to catch double-encoded secrets", () => {
  const doubleEncoded = encodeURIComponent(encodeURIComponent("someone@example.com"));
  const result = analyzeRemoteUrl(`https://evil.test/p.png?u=${doubleEncoded}`, { contextTexts: [], rules });
  assert.equal(result.level, "high");
  assert.ok(result.signals.some(signal => signal.kind === "privacy" && /Email address/.test(signal.detail)));

  const tripleEncoded = encodeURIComponent(doubleEncoded);
  assert.ok(decodedVariants(tripleEncoded).includes("someone@example.com"));

  const fiveEncoded = encodeURIComponent(encodeURIComponent(tripleEncoded));
  assert.equal(decodedVariants(fiveEncoded).includes("someone@example.com"), false);
});

test("remoteMediaGate.allow only auto-loads allowlisted hosts over explicit https on the default port", () => {
  const plugin = { settings: { remoteMediaAllowedHosts: ["cdn.example.org", ""], piiRules: [] } };
  const session = { history: [], requestTraceEntries: [] };
  const { allow } = remoteMediaGate(plugin, session, {});

  assert.equal(allow(null, { urls: ["https://cdn.example.org/a.png"] }), true);
  assert.equal(allow(null, { urls: ["https://cdn.example.org:443/a.png"] }), true);
  assert.equal(allow(null, { urls: ["http://cdn.example.org/a.png"] }), false);
  assert.equal(allow(null, { urls: ["ftp://cdn.example.org/a.png"] }), false);
  assert.equal(allow(null, { urls: ["https://cdn.example.org:8443/a.png"] }), false);
  assert.equal(allow(null, { urls: ["//cdn.example.org/a.png"] }), false);
  assert.equal(allow(null, { urls: ["\\\\cdn.example.org/a.png"] }), false);
  assert.equal(allow(null, { urls: ["https://exa mple.test/a.png"] }), false);
  assert.equal(allow(null, { urls: [] }), false);
});
