const { compiledRe2 } = require("../shared/re2-cache");
const { ALL_VAULT_CONTENT } = require("./pii-rules");
const { MCP_RESULT_PREFIX } = require("../mcp/chat-tools");

const MAX_SHOWN_MATCHES = 5;
const MAX_MATCH_DISPLAY_LENGTH = 120;
const MAX_CONTEXT_DISPLAY_LENGTH = 160;
const CONTEXT_RADIUS = 80;
const MAX_JSON_SCAN_DEPTH = 4;
const JSON_ESCAPE_PATTERN = /\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt])/;
// Keep chunks well below re2-wasm's heap limit even for worst-case 3-byte UTF-8 text.
const RE2_CHUNK_CHARS = 1024 * 1024;
const RE2_CHUNK_OVERLAP_CHARS = 4 * 1024;

function isHexDigit(code) {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66);
}

function isJsonWhitespace(code) {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isDigit(code) {
  return code >= 0x30 && code <= 0x39;
}

function jsonStringEnd(text, start) {
  let i = start + 1;
  let hasEscape = false;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 0x22) return { end: i + 1, hasEscape };
    if (ch < 0x20) return null;
    if (ch === 0x5c) {
      if (i + 1 >= text.length) return null;
      const esc = text.charCodeAt(i + 1);
      if (esc === 0x75) {
        if (i + 5 >= text.length || !isHexDigit(text.charCodeAt(i + 2)) ||
            !isHexDigit(text.charCodeAt(i + 3)) || !isHexDigit(text.charCodeAt(i + 4)) ||
            !isHexDigit(text.charCodeAt(i + 5))) {
          return null;
        }
        hasEscape = true;
        i += 6;
        continue;
      }
      if (esc === 0x22 || esc === 0x5c || esc === 0x2f || esc === 0x62 ||
          esc === 0x66 || esc === 0x6e || esc === 0x72 || esc === 0x74) {
        hasEscape = true;
        i += 2;
        continue;
      }
      return null;
    }
    i++;
  }
  return null;
}

function jsonNumberEnd(text, start) {
  let i = start;
  if (text.charCodeAt(i) === 0x2d) i++;
  if (i >= text.length) return -1;
  if (text.charCodeAt(i) === 0x30) {
    i++;
  } else if (text.charCodeAt(i) >= 0x31 && text.charCodeAt(i) <= 0x39) {
    i++;
    while (i < text.length && isDigit(text.charCodeAt(i))) i++;
  } else {
    return -1;
  }
  if (i < text.length && text.charCodeAt(i) === 0x2e) {
    i++;
    if (i >= text.length || !isDigit(text.charCodeAt(i))) return -1;
    while (i < text.length && isDigit(text.charCodeAt(i))) i++;
  }
  if (i < text.length && (text.charCodeAt(i) === 0x65 || text.charCodeAt(i) === 0x45)) {
    i++;
    if (i < text.length && (text.charCodeAt(i) === 0x2b || text.charCodeAt(i) === 0x2d)) i++;
    if (i >= text.length || !isDigit(text.charCodeAt(i))) return -1;
    while (i < text.length && isDigit(text.charCodeAt(i))) i++;
  }
  return i;
}

// Iterative RFC 8259 scanner; records still-open container offsets on failure so callers stay O(n).
function jsonContainerEnd(text, start, failedStarts) {
  const first = text.charCodeAt(start);
  const stack = [{ pos: start, type: first, state: first === 0x7b ? "obj-start" : "arr-start" }];
  let i = start + 1;
  let hasEscape = false;
  const fail = () => {
    for (const frame of stack) failedStarts.add(frame.pos);
    return null;
  };
  while (i < text.length) {
    while (i < text.length && isJsonWhitespace(text.charCodeAt(i))) i++;
    if (i >= text.length) return fail();
    const frame = stack[stack.length - 1];
    const ch = text.charCodeAt(i);
    if (frame.state === "obj-start" || frame.state === "obj-key") {
      if (ch === 0x7d && frame.state === "obj-start") {
        stack.pop();
        i++;
        if (!stack.length) return { end: i, hasEscape };
        continue;
      }
      if (ch !== 0x22) return fail();
      const parsed = jsonStringEnd(text, i);
      if (!parsed) return fail();
      hasEscape ||= parsed.hasEscape;
      frame.state = "obj-colon";
      i = parsed.end;
      continue;
    }
    if (frame.state === "obj-colon") {
      if (ch !== 0x3a) return fail();
      frame.state = "obj-val";
      i++;
      continue;
    }
    if (frame.state === "obj-after") {
      if (ch === 0x7d) {
        stack.pop();
        i++;
        if (!stack.length) return { end: i, hasEscape };
        continue;
      }
      if (ch !== 0x2c) return fail();
      frame.state = "obj-key";
      i++;
      continue;
    }
    if (frame.state === "arr-after") {
      if (ch === 0x5d) {
        stack.pop();
        i++;
        if (!stack.length) return { end: i, hasEscape };
        continue;
      }
      if (ch !== 0x2c) return fail();
      frame.state = "arr-val";
      i++;
      continue;
    }
    if (ch === 0x5d && frame.state === "arr-start") {
      stack.pop();
      i++;
      if (!stack.length) return { end: i, hasEscape };
      continue;
    }
    frame.state = frame.type === 0x7b ? "obj-after" : "arr-after";
    if (ch === 0x7b || ch === 0x5b) {
      stack.push({ pos: i, type: ch, state: ch === 0x7b ? "obj-start" : "arr-start" });
      i++;
    } else if (ch === 0x22) {
      const parsed = jsonStringEnd(text, i);
      if (!parsed) return fail();
      hasEscape ||= parsed.hasEscape;
      i = parsed.end;
    } else if (ch === 0x74 && text.startsWith("true", i)) {
      i += 4;
    } else if (ch === 0x66 && text.startsWith("false", i)) {
      i += 5;
    } else if (ch === 0x6e && text.startsWith("null", i)) {
      i += 4;
    } else {
      const numEnd = jsonNumberEnd(text, i);
      if (numEnd < 0) return fail();
      i = numEnd;
    }
  }
  return fail();
}

function* findEmbeddedJsonSpans(text) {
  const failedStarts = new Set();
  let i = 0;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 0x7b || ch === 0x5b) {
      if (!failedStarts.has(i)) {
        const parsed = jsonContainerEnd(text, i, failedStarts);
        if (parsed) {
          if (parsed.hasEscape) yield { kind: "container", start: i, end: parsed.end };
          i = parsed.end;
          continue;
        }
      }
      i++;
      continue;
    }
    if (ch === 0x22) {
      const parsed = jsonStringEnd(text, i);
      if (parsed) {
        if (parsed.hasEscape) yield { kind: "string", start: i, end: parsed.end };
        i = parsed.end;
        continue;
      }
    }
    i++;
  }
}

function* jsonStringSpans(text) {
  let offset = 0;
  while ((offset = text.indexOf('"', offset)) !== -1) {
    const parsed = jsonStringEnd(text, offset);
    if (!parsed) throw new Error("Unable to scan a JSON string token.");
    yield { text: text.slice(offset, parsed.end), start: offset, end: parsed.end };
    offset = parsed.end;
  }
}

// Distinct matches of a global RE2 regex in `text`; zero-length matches are skipped.
// Yields every non-empty match with UTF-16 start and end offsets (match.index counts code points).
function* matchSingleChunk(regex, text) {
  let codePointIndex = 0;
  let utf16Index = 0;
  regex.lastIndex = 0;
  for (let match = regex.exec(text); match; match = regex.exec(text)) {
    if (match[0].length === 0) { regex.lastIndex++; continue; }
    while (codePointIndex < match.index && utf16Index < text.length) {
      utf16Index += text.codePointAt(utf16Index) > 0xffff ? 2 : 1;
      codePointIndex++;
    }
    yield { text: match[0], start: utf16Index, end: utf16Index + match[0].length };
  }
}

function* matchSpans(regex, text) {
  if (text.length <= RE2_CHUNK_CHARS) {
    yield* matchSingleChunk(regex, text);
    return;
  }
  let coreStart = 0;
  let lastEnd = 0;
  while (coreStart < text.length) {
    let coreEnd = Math.min(coreStart + RE2_CHUNK_CHARS, text.length);
    if (coreEnd < text.length && text.codePointAt(coreEnd - 1) > 0xffff) coreEnd++;
    let winStart = Math.max(0, coreStart - RE2_CHUNK_OVERLAP_CHARS);
    if (winStart > 0 && text.codePointAt(winStart - 1) > 0xffff) winStart--;
    let winEnd = Math.min(text.length, coreEnd + RE2_CHUNK_OVERLAP_CHARS);
    if (winEnd < text.length && text.codePointAt(winEnd - 1) > 0xffff) winEnd++;
    const chunk = text.slice(winStart, winEnd);
    for (const span of matchSingleChunk(regex, chunk)) {
      const start = winStart + span.start;
      const end = winStart + span.end;
      if (start >= coreEnd) break;
      if (start < coreStart || start < lastEnd) continue;
      lastEnd = end;
      yield { text: span.text, start, end };
    }
    coreStart = coreEnd;
  }
}

// Distinct matches of a global RE2 regex in `text`; zero-length matches are skipped.
function collectMatches(regex, text, sources = []) {
  const found = [];
  for (const span of matchSpans(regex, text)) {
    const source = sources.find(item => span.start >= item.start && span.end <= item.end);
    found.push({ text: span.text, context: displayContext(text, span.start, span.text), path: source?.path });
  }
  return found;
}

// File provenance is local metadata, never part of a provider request.
function annotateFileSources(message, sources) {
  Object.defineProperty(message, "piiFileSources", { value: sources });
  return message;
}

function isJsonContainer(text) {
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    // Non-JSON text is scanned as-is.
    return false;
  }
}

function spanSources(sources, start, end, decodedLength) {
  if (!sources.length) return [];
  const containing = sources.find(source => source.start <= start && source.end >= end);
  return containing ? [{ path: containing.path, start: 0, end: decodedLength }] : [];
}

function sliceSources(sources, start, end) {
  if (!sources.length) return [];
  const sliced = [];
  for (const source of sources) {
    const s = Math.max(source.start, start);
    const e = Math.min(source.end, end);
    if (s < e) sliced.push({ path: source.path, start: s - start, end: e - start });
  }
  return sliced;
}

function mapSourceOffset(pos, edits, biasEnd) {
  let delta = 0;
  for (const edit of edits) {
    if (edit.end <= pos) {
      delta += edit.newLength - (edit.end - edit.start);
    } else if (edit.start < pos) {
      return biasEnd ? edit.start + delta + edit.newLength : edit.start + delta;
    } else {
      break;
    }
  }
  return pos + delta;
}

function remapSources(sources, edits) {
  if (!sources.length || !edits.length) return sources;
  const mapped = [];
  for (const source of sources) {
    const start = mapSourceOffset(source.start, edits, false);
    const end = mapSourceOffset(source.end, edits, true);
    if (start < end) mapped.push({ path: source.path, start, end });
  }
  return mapped;
}

// Unpacks JSON-encoded payloads and MCP result envelopes once for scanning or redaction.
function walkTextValue(text, options, transformSegment, knownJson = false) {
  const { sources = [], depth = 0, transformGap = null, transformPrefix = null } = options;
  if (typeof text !== "string" || !text) return { text, changed: false, segments: [], sources };
  if (depth >= MAX_JSON_SCAN_DEPTH && (knownJson || isJsonContainer(text) || text.startsWith(MCP_RESULT_PREFIX) ||
      JSON_ESCAPE_PATTERN.test(text))) {
    const placeholder = "[PII_SCAN_DEPTH_LIMIT]";
    const nextSources = spanSources(sources, 0, text.length, placeholder.length);
    return {
      text: placeholder,
      changed: true,
      depthExceeded: true,
      segments: [{ text: placeholder, sources: nextSources }],
      sources: remapSources(sources, [{ start: 0, end: text.length, newLength: placeholder.length }])
    };
  }
  if (depth < MAX_JSON_SCAN_DEPTH && (knownJson || isJsonContainer(text))) {
    let output = "";
    let cursor = 0;
    let changed = false;
    let depthExceeded = false;
    let segments = [];
    const edits = [];
    for (const token of jsonStringSpans(text)) {
      if (token.start > cursor) {
        const gap = text.slice(cursor, token.start);
        if (transformGap) {
          const gapSources = sliceSources(sources, cursor, token.start);
          const transformedGap = transformGap(gap, gapSources);
          segments.push(...(transformedGap.segments || []));
          output += transformedGap.text;
          if (transformedGap.changed) {
            changed = true;
            edits.push({ start: cursor, end: token.start, newLength: transformedGap.text.length });
          }
        } else {
          output += gap;
        }
      }
      const innerStart = token.start + 1;
      const innerEnd = token.end - 1;
      const decoded = JSON.parse(token.text);
      const tokenSources = spanSources(sources, innerStart, innerEnd, decoded.length);
      const nested = walkTextValue(decoded, { ...options, sources: tokenSources, depth: depth + 1 }, transformSegment);
      segments.push(...nested.segments);
      if (nested.depthExceeded) depthExceeded = true;
      if (nested.changed) {
        const encoded = JSON.stringify(nested.text);
        output += encoded;
        changed = true;
        edits.push({ start: innerStart, end: innerEnd, newLength: encoded.length - 2 });
      } else {
        output += token.text;
      }
      cursor = token.end;
    }
    if (cursor < text.length) {
      const gap = text.slice(cursor);
      if (transformGap) {
        const gapSources = sliceSources(sources, cursor, text.length);
        const transformedGap = transformGap(gap, gapSources);
        segments.push(...(transformedGap.segments || []));
        output += transformedGap.text;
        if (transformedGap.changed) {
          changed = true;
          edits.push({ start: cursor, end: text.length, newLength: transformedGap.text.length });
        }
      } else {
        output += gap;
      }
    }
    return { text: changed ? output : text, changed, depthExceeded, segments, sources: changed ? remapSources(sources, edits) : sources };
  }
  if (depth < MAX_JSON_SCAN_DEPTH && !sources.length && text.startsWith(MCP_RESULT_PREFIX)) {
    const newline = text.indexOf("\n");
    if (newline > 0) {
      const body = text.slice(newline + 1);
      if (isJsonContainer(body)) {
        const headerText = text.slice(0, newline);
        const header = transformPrefix
          ? transformPrefix(headerText)
          : transformSegment(headerText, []);
        const nested = walkTextValue(body, { ...options, sources: [], depth: depth + 1 }, transformSegment, true);
        return {
          text: `${header.text}\n${nested.text}`,
          changed: header.changed || nested.changed,
          depthExceeded: !!nested.depthExceeded,
          segments: [...(header.segments || []), ...nested.segments],
          sources
        };
      }
    }
  }
  if (depth < MAX_JSON_SCAN_DEPTH && JSON_ESCAPE_PATTERN.test(text)) {
    let output = "";
    let cursor = 0;
    let changed = false;
    let depthExceeded = false;
    let segments = [];
    const edits = [];
    let sawSpan = false;
    for (const span of findEmbeddedJsonSpans(text)) {
      sawSpan = true;
      if (span.start > cursor) {
        const gap = text.slice(cursor, span.start);
        const transformedGap = transformSegment(gap, sliceSources(sources, cursor, span.start));
        segments.push(...(transformedGap.segments || []));
        output += transformedGap.text;
        if (transformedGap.changed) {
          changed = true;
          edits.push({ start: cursor, end: span.start, newLength: transformedGap.text.length });
        }
      }
      const raw = text.slice(span.start, span.end);
      if (span.kind === "container") {
        const nested = walkTextValue(raw, { ...options, sources: sliceSources(sources, span.start, span.end), depth },
          transformSegment, true);
        segments.push(...nested.segments);
        if (nested.depthExceeded) depthExceeded = true;
        output += nested.text;
        if (nested.changed) {
          changed = true;
          edits.push({ start: span.start, end: span.end, newLength: nested.text.length });
        }
      } else {
        const decoded = JSON.parse(raw);
        const tokenSources = spanSources(sources, span.start + 1, span.end - 1, decoded.length);
        const nested = walkTextValue(decoded, { ...options, sources: tokenSources, depth: depth + 1 }, transformSegment);
        segments.push(...nested.segments);
        if (nested.depthExceeded) depthExceeded = true;
        if (nested.changed) {
          const encoded = JSON.stringify(nested.text);
          output += encoded;
          changed = true;
          edits.push({ start: span.start + 1, end: span.end - 1, newLength: encoded.length - 2 });
        } else {
          output += raw;
        }
      }
      cursor = span.end;
    }
    if (sawSpan) {
      if (cursor < text.length) {
        const gap = text.slice(cursor);
        const transformedGap = transformSegment(gap, sliceSources(sources, cursor, text.length));
        segments.push(...(transformedGap.segments || []));
        output += transformedGap.text;
        if (transformedGap.changed) {
          changed = true;
          edits.push({ start: cursor, end: text.length, newLength: transformedGap.text.length });
        }
      }
      return { text: changed ? output : text, changed, depthExceeded, segments, sources: changed ? remapSources(sources, edits) : sources };
    }
  }
  const transformed = transformSegment(text, sources);
  return {
    text: transformed.text,
    changed: transformed.changed,
    segments: transformed.segments || [],
    sources: transformed.sources || sources
  };
}

// Unpacks JSON-encoded payloads so escape sequences like \n don't break regex boundaries such as \b.
function extractTextSegmentsResult(text, options = {}) {
  const { sources = [], depth = 0 } = options;
  const scan = (segment, segmentSources) => ({
    text: segment,
    changed: false,
    segments: [{ text: segment, sources: segmentSources }]
  });
  const scanGap = (gap, gapSources) => /[0-9A-Za-z]/.test(gap)
    ? scan(gap, gapSources)
    : { text: gap, changed: false, segments: [] };
  const walked = walkTextValue(text, { sources, depth, transformGap: scanGap }, scan);
  return { segments: walked.segments, depthExceeded: !!walked.depthExceeded };
}

function extractMessageSegments(value, rootMessage = null) {
  const segments = [];
  const seen = new WeakSet();
  let depthExceeded = false;
  const collectText = (text, options) => {
    const result = extractTextSegmentsResult(text, options);
    for (const segment of result.segments) segments.push(segment);
    depthExceeded ||= result.depthExceeded;
  };

  function visit(item) {
    if (typeof item === "string") {
      collectText(item);
      return;
    }
    if (typeof item === "number" || typeof item === "boolean") {
      segments.push({ text: String(item), sources: [] });
      return;
    }
    if (!item || typeof item !== "object" || seen.has(item)) return;
    seen.add(item);
    if (Array.isArray(item)) {
      for (const child of item) visit(child);
      return;
    }
    for (const [key, child] of Object.entries(item)) {
      collectText(key);
      if (rootMessage === item && key === "content" && typeof child === "string") {
        collectText(child, { sources: Array.isArray(item.piiFileSources) ? item.piiFileSources : [] });
      } else {
        visit(child);
      }
    }
  }
  visit(value);
  return { segments, depthExceeded };
}

function displayMatch(text) {
  return text.length > MAX_MATCH_DISPLAY_LENGTH ? text.slice(0, MAX_MATCH_DISPLAY_LENGTH) + "…" : text;
}

function displayContext(text, index, matchedText) {
  const matchLength = matchedText.length;
  const matchStart = Math.max(0, Math.min(index, text.length));
  const start = Math.max(0, matchStart - CONTEXT_RADIUS);
  const end = Math.min(text.length, matchStart + matchLength + CONTEXT_RADIUS);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  const context = text.slice(start, end);
  return (prefix + context + suffix).length > MAX_CONTEXT_DISPLAY_LENGTH
    ? (prefix + context + suffix).slice(0, MAX_CONTEXT_DISPLAY_LENGTH - 1) + "…"
    : prefix + context + suffix;
}

function compileRules(rules) {
  return rules.filter(rule => rule.pattern.trim()).map(rule => ({
    rule, regex: compiledRe2(rule.pattern)
  }));
}

// Each finding names a rule that matched a message and carries the matched text (shown only in the approval
// prompt, so callers must not log or persist it).
// `clean`, when given, skips messages fully scanned with no matches (before approvals or silencing).
// Only reuse it with the same rules.
function findSensitiveContent(messages, rules, approved = new WeakMap(), silenced = new Map(), clean = null) {
  const findings = [];
  const compiledRules = compileRules(rules);
  for (const message of messages) {
    if (clean?.has(message)) continue;
    const { segments: globalSegments, depthExceeded } = extractMessageSegments(message, message);
    if (depthExceeded) {
      findings.push({
        message,
        ruleId: "__pii_scan_depth_limit",
        name: "PII scan depth limit exceeded",
        targets: [ALL_VAULT_CONTENT],
        matches: ["[nested content not safely scanned]"],
        contexts: ["Nested JSON exceeded the privacy scan depth and was blocked fail closed."],
        paths: [],
        moreMatches: false
      });
    }
    let matchedOrSkipped = false;
    const approvedRules = approved.get(message) || new Set();
    const segments = [];
    if (message && typeof message.piiToolName === "string" && typeof message.content === "string") {
      const { segments: resultSegments } = extractTextSegmentsResult(message.content, {
        sources: message.piiFileSources || []
      });
      for (const segment of resultSegments) {
        segments.push({ toolName: message.piiToolName, ...segment });
      }
    }
    if (Array.isArray(message && message.tool_calls)) {
      for (const call of message.tool_calls) {
        const toolName = call && call.function && call.function.name;
        if (typeof toolName !== "string") continue;
        const { segments: argSegments } = extractMessageSegments(call.function.arguments);
        for (const segment of argSegments) {
          segments.push({ toolName, ...segment });
        }
      }
    }
    for (const { rule, regex } of compiledRules) {
      if (approvedRules.has(rule.id)) { matchedOrSkipped = true; continue; }
      const global = rule.targets.includes(ALL_VAULT_CONTENT);
      const matches = global
        ? globalSegments.flatMap(segment => collectMatches(regex, segment.text, segment.sources))
        : segments.filter(segment => rule.targets.includes(segment.toolName))
          .flatMap(segment => collectMatches(regex, segment.text, segment.sources));
      if (matches.length) matchedOrSkipped = true;
      const unsilenced = matches.filter(match => !match.path || !silenced.get(match.path)?.has(rule.id));
      if (unsilenced.length) {
        const distinct = new Map();
        for (const match of unsilenced) {
          if (!distinct.has(match.text)) {
            distinct.set(match.text, match);
          }
        }
        const entries = [...distinct.values()];
        findings.push({
          message, ruleId: rule.id, name: rule.name, targets: rule.targets,
          matches: entries.slice(0, MAX_SHOWN_MATCHES).map(match => displayMatch(match.text)),
          contexts: entries.slice(0, MAX_SHOWN_MATCHES).map(match => match.context),
          paths: [...new Set(unsilenced.map(match => match.path).filter(Boolean))],
          moreMatches: entries.length > MAX_SHOWN_MATCHES
        });
      }
    }
    if (clean && !depthExceeded && !matchedOrSkipped && message && typeof message === "object") clean.add(message);
  }
  return findings;
}

// A redaction context holds what is shared by every value of one message:
//   activeRules    compiled { rule, regex } pairs to apply
//   silenced       path -> rule IDs silenced for that file
//   onlyFileRules  when set, path -> rule IDs: only matches attributed to these files and rules are redacted
//   redactedPaths  when set, collects the paths of files whose text was redacted
function redactString(text, context, sources = []) {
  const { activeRules, silenced = new Map(), onlyFileRules = null, redactedPaths = null } = context;
  if (typeof text !== "string" || !text || !activeRules.length) return { text, changed: false, sources };
  const spans = [];
  for (const { rule, regex } of activeRules) {
    for (const span of matchSpans(regex, text)) {
      const { start, end } = span;
      const source = sources.find(item => start >= item.start && end <= item.end);
      if (onlyFileRules && (!source?.path || !onlyFileRules.get(source.path)?.has(rule.id))) continue;
      if (source?.path && silenced.get(source.path)?.has(rule.id)) continue;
      spans.push({ start, end, replacement: `[REDACTED: ${rule.name}]`, path: source?.path });
    }
  }
  if (!spans.length) return { text, changed: false, sources };
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  let output = "";
  let cursor = 0;
  const edits = [];
  for (const span of spans) {
    if (span.start < cursor) continue;
    if (redactedPaths && span.path) redactedPaths.add(span.path);
    output += text.slice(cursor, span.start) + span.replacement;
    edits.push({ start: span.start, end: span.end, newLength: span.replacement.length });
    cursor = span.end;
  }
  output += text.slice(cursor);
  return { text: output, changed: true, sources: remapSources(sources, edits) };
}

function redactTextValue(text, context, sources = []) {
  if (typeof text !== "string" || !text || (!context.activeRules.length && !context.redactDepthLimit)) {
    return { text, changed: false, sources };
  }
  const transformGap = (gap, gapSources) => redactString(gap, context, gapSources);
  return walkTextValue(text, { sources, transformGap, transformPrefix: header => redactString(header, context) },
    (segment, segmentSources) => redactString(segment, context, segmentSources));
}

// Strings yield { text, changed }; other values { value, changed }. Only `rootMessage.content` carries file sources.
function redactValue(value, context, rootMessage = null) {
  if (typeof value === "string") return redactTextValue(value, context);
  if (typeof value === "number" || typeof value === "boolean") {
    const redacted = redactString(String(value), context);
    return { value: redacted.changed ? redacted.text : value, changed: redacted.changed };
  }
  if (!value || typeof value !== "object") return { value, changed: false };
  const redactedChild = child => {
    const redacted = redactValue(child, context);
    return redacted.changed ? (typeof child === "string" ? redacted.text : redacted.value) : child;
  };
  if (Array.isArray(value)) {
    const next = value.map(redactedChild);
    const changed = next.some((item, index) => item !== value[index]);
    return { value: changed ? next : value, changed };
  }
  let changed = false;
  const next = {};
  for (const [key, child] of Object.entries(value)) {
    const redactedKey = redactTextValue(key, context).text;
    let nextValue;
    if (rootMessage === value && key === "content" && typeof child === "string") {
      const redactedContent = redactTextValue(child, context, Array.isArray(value.piiFileSources) ? value.piiFileSources : []);
      nextValue = redactedContent.text;
      if (redactedContent.changed && Array.isArray(value.piiFileSources)) context.contentSources = redactedContent.sources;
    } else {
      nextValue = redactedChild(child);
    }
    Object.defineProperty(next, redactedKey, { value: nextValue, enumerable: true, writable: true, configurable: true });
    if (redactedKey !== key || nextValue !== child) changed = true;
  }
  return { value: changed ? next : value, changed };
}

function redactSensitiveContent(messages, rules, approved = new WeakMap(), silenced = new Map(), onlyFileRules = null) {
  const compiledRules = compileRules(rules);
  return messages.map(message => {
    const approvedRules = approved.get(message) || new Set();
    const active = compiledRules.filter(({ rule }) => !approvedRules.has(rule.id));
    const redactDepthLimit = !onlyFileRules && compiledRules.length > 0 && !approvedRules.has("__pii_scan_depth_limit");
    if (!active.length && !redactDepthLimit) return message;
    const globalRules = active.filter(({ rule }) => rule.targets.includes(ALL_VAULT_CONTENT));
    const targetedRules = active.filter(({ rule }) => !rule.targets.includes(ALL_VAULT_CONTENT));
    if (typeof message === "string") {
      return redactTextValue(message, { activeRules: globalRules, silenced, onlyFileRules, redactDepthLimit }).text;
    }
    if (!message || typeof message !== "object") return message;
    const redactedPaths = new Set(message.piiRedactedPaths || []);
    let fileSources = Array.isArray(message.piiFileSources) ? message.piiFileSources : null;
    const context = (activeRules, includeDepthLimit = false) => ({
      activeRules, silenced, onlyFileRules, redactedPaths, redactDepthLimit: includeDepthLimit, contentSources: fileSources
    });
    const rulesFor = toolName => targetedRules.filter(({ rule }) => rule.targets.includes(toolName));
    let current = message;
    if (globalRules.length || redactDepthLimit) {
      const ctx = context(globalRules, redactDepthLimit);
      current = redactValue(current, ctx, current).value;
      if (ctx.contentSources) fileSources = ctx.contentSources;
    }
    if (targetedRules.length) {
      const toolRules = typeof message.piiToolName === "string" ? rulesFor(message.piiToolName) : [];
      if (toolRules.length && typeof current.content === "string") {
        const redacted = redactTextValue(current.content, context(toolRules), fileSources || []);
        if (redacted.changed) {
          current = { ...current, content: redacted.text };
          if (fileSources) fileSources = redacted.sources;
        }
      }
      if (Array.isArray(current.tool_calls)) {
        const nextCalls = current.tool_calls.map(call => {
          const toolName = call?.function?.name;
          const callRules = typeof toolName === "string" ? rulesFor(toolName) : [];
          if (!callRules.length) return call;
          const args = call.function.arguments;
          const redacted = redactValue(args, context(callRules));
          if (!redacted.changed) return call;
          return { ...call, function: { ...call.function, arguments: typeof args === "string" ? redacted.text : redacted.value } };
        });
        if (nextCalls.some((call, index) => call !== current.tool_calls[index])) current = { ...current, tool_calls: nextCalls };
      }
    }
    if (current === message) return message;
    if (typeof message.piiToolName === "string") {
      Object.defineProperty(current, "piiToolName", { value: message.piiToolName });
    }
    if (Array.isArray(fileSources)) {
      annotateFileSources(current, fileSources);
    }
    if (redactedPaths.size) {
      Object.defineProperty(current, "piiRedactedPaths", { value: redactedPaths });
    }
    return current;
  });
}

function summarizeSensitiveContent(findings) {
  const summary = new Map();
  for (const finding of findings) {
    if (!summary.has(finding.ruleId)) {
      summary.set(finding.ruleId, { ruleId: finding.ruleId, name: finding.name, count: 0, matches: [], contexts: [], paths: [], moreMatches: false });
    }
    const entry = summary.get(finding.ruleId);
    entry.count++;
    for (const path of finding.paths || []) if (!entry.paths.includes(path)) entry.paths.push(path);
    for (const [index, match] of (finding.matches || []).entries()) {
      if (entry.matches.includes(match)) continue;
      if (entry.matches.length < MAX_SHOWN_MATCHES) {
        entry.matches.push(match);
        entry.contexts.push(finding.contexts?.[index] || "");
      }
      else entry.moreMatches = true;
    }
    if (finding.moreMatches) entry.moreMatches = true;
  }
  return [...summary.values()];
}

// Inverts a summary for display: each matched text with the names of the rules it breaks and nearby context.
function groupMatchesByText(summary) {
  const groups = new Map();
  for (const rule of summary) {
    for (let i = 0; i < (rule.matches || []).length; i++) {
      const text = rule.matches[i];
      if (!groups.has(text)) groups.set(text, { rules: [], contexts: [] });
      const group = groups.get(text);
      if (!group.rules.includes(rule.name)) group.rules.push(rule.name);
      const context = rule.contexts?.[i];
      if (context && !group.contexts.includes(context)) group.contexts.push(context);
    }
  }
  return [...groups].map(([text, value]) => ({ text, rules: value.rules, contexts: value.contexts }));
}

module.exports = {
  annotateFileSources, findSensitiveContent, redactSensitiveContent,
  summarizeSensitiveContent, groupMatchesByText
};
