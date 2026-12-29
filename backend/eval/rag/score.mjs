export const cutoffs = [1, 3, 5, 10];

function dcg(ranks) {
  return ranks.reduce((sum, rank) => sum + 1 / Math.log2(rank + 1), 0);
}

export function score(groups, ranking) {
  if (!groups.length) return null;
  const ranks = groups.map(group => {
    const index = ranking.slice(0, 10).findIndex(key => group.includes(key));
    return index < 0 ? null : index + 1;
  });
  const found = ranks.filter(Boolean);
  const at = {};
  for (const k of cutoffs) {
    const matches = found.filter(rank => rank <= k).length;
    at[k] = {
      recall: matches / groups.length,
      precision: matches / k,
      hit: Number(matches > 0),
      full: Number(matches === groups.length),
    };
  }
  const ideal = Array.from({ length: Math.min(10, groups.length) }, (_, i) => i + 1);
  return {
    ranks, at,
    rr10: found.length ? 1 / Math.min(...found) : 0,
    ndcg10: dcg(found) / dcg(ideal),
    missing: groups.filter((_, i) => ranks[i] === null),
  };
}

function summarize(rows) {
  const positives = rows.filter(row => row.score);
  const controls = rows.filter(row => !row.score);
  const average = select => positives.reduce((sum, row) => sum + select(row.score), 0) / positives.length;
  const totals = {
    total: rows.length,
    positives: positives.length,
    controls: controls.length,
    controlCandidates: controls.reduce((sum, row) => sum + row.ranking.length, 0),
    controlsWithCandidates: controls.filter(row => row.ranking.length).length,
    emptyPositive: positives.filter(row => !row.ranking.length).length,
    misses: positives.filter(row => !row.score.at[10].hit).map(row => row.id),
    incomplete: positives.filter(row => !row.score.at[10].full).map(row => row.id),
    forbiddenHits: rows.reduce((sum, row) => sum + row.forbiddenHits.length, 0),
  };
  if (!positives.length) return { ...totals, metrics: null };
  const at = {};
  for (const k of cutoffs) {
    at[k] = {};
    for (const metric of ['recall', 'precision', 'hit', 'full']) {
      at[k][metric] = average(score => score.at[k][metric]);
    }
  }
  return { ...totals, metrics: { at, mrr10: average(score => score.rr10), ndcg10: average(score => score.ndcg10) } };
}

export function inspectRankings({ cases, passages }, rankings) {
  const keys = new Set(passages.map(p => p.key));
  if (!Array.isArray(rankings) || rankings.length !== cases.length) throw Error('排名记录数与分组题数不符');
  return cases.map((item, i) => {
    const result = rankings[i];
    const ranking = result?.ranking;
    if (result?.id !== item.id || !Array.isArray(ranking) || ranking.length > 10 ||
        ranking.some(key => !keys.has(key)) || new Set(ranking).size !== ranking.length) {
      throw Error('排名缺失、重复、跨组或格式异常 ' + item.id);
    }
    const forbiddenHits = ranking.filter(key => item.forbidden.includes(key));
    return { ...item, ranking, forbiddenHits };
  });
}

export function evaluate(data, rankings) {
  const { split } = data;
  const rows = inspectRankings(data, rankings);
  const violations = rows.filter(row => row.forbiddenHits.length);
  if (violations.length) {
    const failures = violations.map(({ id, forbiddenHits }) => ({ id, forbiddenHits }));
    return {
      valid: false, split, failures, forbiddenHits: failures.flatMap(item => item.forbiddenHits).length,
      rows,
    };
  }
  for (const row of rows) row.score = score(row.groups, row.ranking);
  const byCategory = {};
  for (const [category, items] of Object.entries(Object.groupBy(rows, item => item.category))) {
    byCategory[category] = summarize(items);
  }
  return { valid: true, split, rows, overall: summarize(rows), byCategory };
}
