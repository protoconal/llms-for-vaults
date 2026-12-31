// Shared cosine similarity and relevance-ranking helpers for all vector-store backends.

const DEFAULT_PRIORITY_BOOST = 0.15;

function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return null;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = (Math.sqrt(normA) || 1) * (Math.sqrt(normB) || 1);
  return dot / denom;
}

function normalizeMinScore(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function rankResults(results, {
  minScore = null,
  priorityPaths = [],
  priorityBoost = DEFAULT_PRIORITY_BOOST,
  limit = 5
} = {}) {
  const prioritySet = new Set(Array.isArray(priorityPaths) ? priorityPaths : []);
  const boost = Number.isFinite(Number(priorityBoost)) ? Math.max(0, Number(priorityBoost)) : 0;
  const hasCutoff = typeof minScore === "number" && Number.isFinite(minScore) && minScore > 0;

  const scored = results.map((item, index) => {
    const rawScore = typeof item.score === "number" && Number.isFinite(item.score) ? item.score : null;
    const prioritized = prioritySet.has(item.path);
    const adjustedScore = rawScore === null ? null : rawScore + (prioritized ? boost : 0);
    return { item, index, rawScore, adjustedScore, prioritized };
  });

  const filtered = hasCutoff
    ? scored.filter(entry => entry.adjustedScore === null || entry.adjustedScore >= minScore)
    : scored;

  filtered.sort((a, b) => {
    if (prioritySet.size > 0) {
      const scoreA = a.adjustedScore ?? -Infinity;
      const scoreB = b.adjustedScore ?? -Infinity;
      if (scoreA !== scoreB) return scoreB - scoreA;
      if ((a.rawScore ?? -Infinity) !== (b.rawScore ?? -Infinity)) return (b.rawScore ?? -Infinity) - (a.rawScore ?? -Infinity);
      if (a.prioritized !== b.prioritized) return a.prioritized ? -1 : 1;
    }
    return a.index - b.index;
  });

  return filtered.slice(0, limit);
}

module.exports = { DEFAULT_PRIORITY_BOOST, cosineSimilarity, normalizeMinScore, rankResults };
