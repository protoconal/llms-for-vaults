const test = require("node:test");
const assert = require("node:assert/strict");
const { isRemoteUrl, srcsetUrls, cssUrls, strippedUrl, gateRemoteMedia, renderGatedMarkdown } = require("../../src/chat/ui/remote-media");

function matchesSimpleSelector(el, selector) {
  return selector.split(",").some(part => {
    const token = part.trim().toLowerCase();
    if (token === "*") return true;
    const attrMatch = /^\[([a-z0-9:_-]+)\]$/.exec(token);
    if (attrMatch) return el.hasAttribute(attrMatch[1]);
    return el.tagName.toLowerCase() === token;
  });
}

function createFakeDom({ MutationObserver } = {}) {
  const doc = {
    defaultView: MutationObserver ? { MutationObserver } : undefined,
    body: null,
    createElement(tag) {
      const attrs = new Map();
      const listeners = new Map();
      const el = {
        tagName: tag.toUpperCase(),
        nodeType: 1,
        ownerDocument: doc,
        parentNode: null,
        get parentElement() { return this.parentNode; },
        childNodes: [],
        style: {},
        className: "",
        type: "",
        textContent: "",
        title: "",
        disabled: false,
        get attributes() { return [...attrs.entries()].map(([name, value]) => ({ name, value })); },
        getAttribute(name) { return attrs.has(name.toLowerCase()) ? attrs.get(name.toLowerCase()) : null; },
        setAttribute(name, value) { attrs.set(name.toLowerCase(), String(value)); },
        removeAttribute(name) { attrs.delete(name.toLowerCase()); },
        hasAttribute(name) { return attrs.has(name.toLowerCase()); },
        appendChild(child) {
          child.remove();
          child.parentNode = this;
          this.childNodes.push(child);
          if (child.tagName === "IFRAME") {
            const frameDoc = createFakeDom({ MutationObserver });
            child.contentDocument = frameDoc;
            queueMicrotask(() => {
              for (const fn of listeners.get("load") || []) fn();
              for (const fn of child._listeners.get("load") || []) fn();
            });
          }
          return child;
        },
        _listeners: listeners,
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        async dispatchClick() {
          for (const fn of listeners.get("click") || []) {
            await fn({ preventDefault() {}, stopPropagation() {} });
          }
        },
        remove() {
          if (!this.parentNode) return;
          const idx = this.parentNode.childNodes.indexOf(this);
          if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
          this.parentNode = null;
        },
        replaceWith(other) {
          if (!this.parentNode) return;
          other.remove();
          const idx = this.parentNode.childNodes.indexOf(this);
          if (idx >= 0) {
            other.parentNode = this.parentNode;
            this.parentNode.childNodes[idx] = other;
            this.parentNode = null;
          }
        },
        replaceChildren(...nodes) {
          for (const child of this.childNodes) child.parentNode = null;
          this.childNodes = [];
          for (const node of nodes) this.appendChild(node);
        },
        contains(target) {
          for (let cur = target; cur; cur = cur.parentNode) if (cur === this) return true;
          return false;
        },
        closest(selector) {
          for (let cur = this; cur; cur = cur.parentNode) if (matchesSimpleSelector(cur, selector)) return cur;
          return null;
        },
        querySelectorAll(selector) {
          const found = [];
          const walk = node => {
            for (const child of node.childNodes) {
              if (matchesSimpleSelector(child, selector)) found.push(child);
              walk(child);
            }
          };
          walk(this);
          return found;
        },
        cloneNode(deep = false) {
          const copy = doc.createElement(this.tagName);
          for (const [k, v] of attrs) copy.setAttribute(k, v);
          copy.textContent = this.textContent;
          if (deep) for (const child of this.childNodes) copy.appendChild(child.cloneNode(true));
          return copy;
        }
      };
      return el;
    },
    adoptNode(node) { node.remove(); node.ownerDocument = doc; return node; },
    importNode(node, deep) { return node.cloneNode(deep); }
  };
  doc.body = doc.createElement("body");
  return doc;
}

test("remote media URLs include network and protocol-relative URLs but not local app resources", () => {
  for (const url of ["https://evil.test/a.png?d=secret", "http://x", " HTTPS://x", "//evil.test/x", "ftp://x/y", "file:///etc/passwd"]) {
    assert.equal(isRemoteUrl(url), true, url);
  }
  for (const url of ["app://obsidian.md/x.png", "data:image/png;base64,AA", "blob:app://x", "image.png", "./a/b.png", "#anchor", "", null]) {
    assert.equal(isRemoteUrl(url), false, String(url));
  }
});

test("remote media URL checks ignore embedded whitespace and normalize scheme boundaries", () => {
  assert.equal(isRemoteUrl("ht\u0009tps://evil.test/a.png"), true);
  assert.equal(isRemoteUrl("https\u000a://evil.test/a.png"), true);
  assert.equal(isRemoteUrl(" app://obsidian.md/a.png "), false);
});

test("srcset and CSS URL extraction finds every candidate", () => {
  assert.deepEqual(srcsetUrls("a.png 1x, https://evil.test/b.png 2x,  c.png"), ["a.png", "https://evil.test/b.png", "c.png"]);
  assert.deepEqual(cssUrls(`background: url("https://evil.test/x"); @import 'https://evil.test/y.css'; b: url(z.png)`),
    ["https://evil.test/x", "https://evil.test/y.css", "z.png"]);
});

test("CSS URL extraction is case-insensitive, survives unpaired surrogates and cache eviction", () => {
  const { compiledRe2 } = require("../../src/shared/re2-cache");
  assert.deepEqual(cssUrls(`a: URL( 'https://evil.test/x' ); @IMPORT "//evil.test/y.css"`),
    ["https://evil.test/x", "//evil.test/y.css"]);
  assert.deepEqual(cssUrls("a: url(\ud800https://evil.test/x)").length, 1);
  for (let i = 0; i < 300; i++) compiledRe2(`media-fill-${i}`);
  assert.deepEqual(cssUrls("b: url(z.png)"), ["z.png"]);
});

test("stripping a media URL removes its query string and fragment only", () => {
  assert.equal(strippedUrl("https://evil.test/a/b.png?d=secret#more"), "https://evil.test/a/b.png");
  assert.equal(strippedUrl("//evil.test/p.png?x=1"), "https://evil.test/p.png");
});

test("leading control characters cannot hide a remote scheme or host", () => {
  for (const url of ["\u0001https://evil.test/?d=s", "\u0000//evil.test/x", "\u001f https://evil.test/",
    "\\/evil.test/x", "/\\evil.test/x", "\\\\evil.test/x"]) {
    assert.equal(isRemoteUrl(url), true, JSON.stringify(url));
  }
  assert.equal(isRemoteUrl("\u0001app://obsidian.md/a.png"), false);
});

test("an unparseable URL is emptied instead of keeping its query string", () => {
  assert.equal(strippedUrl("https://exa mple.test/?d=secret"), "");
});

test("srcset parsing preserves commas inside URLs and parenthesized descriptors", () => {
  assert.deepEqual(
    srcsetUrls("https://example.com/a,b?q=1 2x, https://example.com/c?x=2 1x"),
    ["https://example.com/a,b?q=1", "https://example.com/c?x=2"]
  );
  assert.deepEqual(
    srcsetUrls("https://example.com/a,b?q=1, https://example.com/c?x=2"),
    ["https://example.com/a,b?q=1", "https://example.com/c?x=2"]
  );
  assert.deepEqual(
    srcsetUrls("https://example.com/a.png (1, 2) 2x, https://example.com/b.png 1x"),
    ["https://example.com/a.png", "https://example.com/b.png"]
  );
  assert.deepEqual(srcsetUrls("a.png 2x,b.png 1x"), ["a.png", "b.png"]);
});

test("gateRemoteMedia strips dangerous xlink:href schemes, ping, attributionsrc and remote CSS URL attributes", () => {
  const doc = createFakeDom();
  const root = doc.createElement("div");
  const link = doc.createElement("a");
  link.setAttribute("href", "https://example.com");
  link.setAttribute("ping", "https://tracker.test/ping");
  link.setAttribute("attributionsrc", "https://tracker.test/attr");
  const area = doc.createElement("area");
  area.setAttribute("xlink:href", "vbscript:msgbox(1)");
  area.setAttribute("ping", "https://tracker.test/area");
  const svgImg = doc.createElement("image");
  svgImg.setAttribute("xlink:href", " java\tscript:alert(1)");
  const img = doc.createElement("img");
  img.setAttribute("src", "app://obsidian.md/local.png");
  img.setAttribute("attributionsrc", "https://tracker.test/img");
  const shape = doc.createElement("path");
  shape.setAttribute("fill", "url(https://evil.test/x.svg)");
  root.appendChild(link);
  root.appendChild(area);
  root.appendChild(svgImg);
  root.appendChild(img);
  root.appendChild(shape);

  gateRemoteMedia(root);
  assert.equal(link.getAttribute("href"), "https://example.com");
  assert.equal(link.hasAttribute("ping"), false);
  assert.equal(link.hasAttribute("attributionsrc"), false);
  assert.equal(area.hasAttribute("xlink:href"), false);
  assert.equal(area.hasAttribute("ping"), false);
  assert.equal(svgImg.hasAttribute("xlink:href"), false);
  assert.equal(img.hasAttribute("attributionsrc"), false);
  assert.equal(shape.hasAttribute("fill"), false);
});

test("stripped srcset preserves URL commas and descriptors and drops unparseable entries", async () => {
  const doc = createFakeDom();
  const host = doc.createElement("div");
  doc.body.appendChild(host);
  await renderGatedMarkdown(host, "", (_md, container) => {
    const img = container.ownerDocument.createElement("img");
    img.setAttribute("srcset", "https://example.com/a,b?q=1 2x, https://[bad/c.png 3x, https://example.com/d?x=2 1x");
    container.appendChild(img);
  }, { review: async () => "stripped" });

  await host.childNodes[0].dispatchClick();
  assert.equal(host.childNodes[0].getAttribute("srcset"), "https://example.com/a,b 2x, https://example.com/d 1x");
});

test("observeGatedNode disconnects its MutationObserver when the render is no longer current", async () => {
  const observers = [];
  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.observeCount = 0;
      this.disconnected = false;
      observers.push(this);
    }
    observe() { this.observeCount++; }
    disconnect() { this.disconnected = true; }
  }
  const doc = createFakeDom({ MutationObserver: FakeMutationObserver });
  const host = doc.createElement("div");
  doc.body.appendChild(host);
  let current = true;
  await renderGatedMarkdown(host, "", (_md, container) => {
    const p = container.ownerDocument.createElement("p");
    p.textContent = "hi";
    container.appendChild(p);
  }, { isCurrent: () => current });

  assert.equal(observers.length, 1);
  assert.equal(observers[0].observeCount, 1);
  current = false;
  observers[0].callback();
  assert.equal(observers[0].disconnected, true);
  assert.equal(observers[0].observeCount, 1);
});
