// Stage-wide and intra-cell causal story ordering with feedback-cycle breaking and writer->viewer precedence.

function compareEventCoords(a, b) {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  if (a.sequence !== b.sequence) return a.sequence - b.sequence;
  return a.step - b.step;
}

function scoreDirectedEdges(fromSlice, toSlice, pairEdges) {
  let score = 0;
  if (fromSlice.firstEventCoord && toSlice.firstEventCoord) {
    const cmp = compareEventCoords(fromSlice.firstEventCoord, toSlice.firstEventCoord);
    if (cmp < 0) score += 1000;
    else if (cmp > 0) score -= 1000;
  }
  for (const e of pairEdges) {
    if (e.source === 'explicit-relay' || e.kind === 'automated-policy' || e.kind === 'notification') {
      score += 100;
    }
    if (e.queueChange || e.filter) score += 10;
    if (e.confirmed) score += 1;
  }
  return score;
}

function collectPairEdgeBundles(byName, edges) {
  const bundles = new Map();
  for (const e of edges) {
    if (e.fromStory === e.toStory || !byName.has(e.fromStory) || !byName.has(e.toStory)) continue;
    const key = `${e.fromStory}->${e.toStory}`;
    if (!bundles.has(key)) bundles.set(key, []);
    bundles.get(key).push(e);
  }
  return bundles;
}

function addDirectedLink(adj, inDegree, fromName, toName) {
  if (adj.get(fromName).has(toName)) return;
  adj.get(fromName).add(toName);
  inDegree.set(toName, inDegree.get(toName) + 1);
}

function shouldKeepDirectedPair(fromName, toName, bundles, byName, stageRank) {
  const fromSlice = byName.get(fromName);
  const toSlice = byName.get(toName);
  if (fromSlice.firstEventCoord && toSlice.firstEventCoord && compareEventCoords(fromSlice.firstEventCoord, toSlice.firstEventCoord) > 0) {
    return false;
  }
  const revKey = `${toName}->${fromName}`;
  if (!bundles.has(revKey)) return true;
  const fwdScore = scoreDirectedEdges(fromSlice, toSlice, bundles.get(`${fromName}->${toName}`));
  const revScore = scoreDirectedEdges(toSlice, fromSlice, bundles.get(revKey));
  if (fwdScore !== revScore) return fwdScore > revScore;
  return (stageRank.get(fromName) ?? 0) < (stageRank.get(toName) ?? 0);
}

function indexWritersByReadModel(slices) {
  const writersByRm = new Map();
  for (const s of slices) {
    for (const rm of s.updatedReadModels ?? []) {
      if (!writersByRm.has(rm.name)) writersByRm.set(rm.name, []);
      writersByRm.get(rm.name).push(s);
    }
  }
  return writersByRm;
}

function canLinkWriterToViewer(writer, viewer, adj) {
  if (writer.name === viewer.name || adj.get(viewer.name).has(writer.name)) return false;
  if (!writer.firstEventCoord || !viewer.firstEventCoord) return true;
  return compareEventCoords(writer.firstEventCoord, viewer.firstEventCoord) <= 0;
}

function addWriterToViewerLinks(slices, adj, inDegree) {
  const writersByRm = indexWritersByReadModel(slices);
  for (const viewer of slices) {
    if ((viewer.dispatchedCommands ?? []).length > 0) continue;
    for (const v of viewer.views ?? []) {
      for (const writer of writersByRm.get(v.name) ?? []) {
        if (canLinkWriterToViewer(writer, viewer, adj)) {
          addDirectedLink(adj, inDegree, writer.name, viewer.name);
        }
      }
    }
  }
}

function buildCausalGraph(slices, edges, stageRank) {
  const byName = new Map(slices.map(s => [s.name, s]));
  const inDegree = new Map(slices.map(s => [s.name, 0]));
  const adj = new Map(slices.map(s => [s.name, new Set()]));
  const bundles = collectPairEdgeBundles(byName, edges);
  for (const key of bundles.keys()) {
    const [fromName, toName] = key.split('->');
    if (shouldKeepDirectedPair(fromName, toName, bundles, byName, stageRank)) {
      addDirectedLink(adj, inDegree, fromName, toName);
    }
  }
  addWriterToViewerLinks(slices, adj, inDegree);
  return { byName, inDegree, adj };
}

export function orderStoriesCausally(slices, stageStoryNames, edges) {
  if (slices.length <= 1) return [...slices];
  const stageRank = new Map(stageStoryNames.map((name, i) => [name, i]));
  const compareBase = (a, b) =>
    compareEventCoords(a.firstEventCoord, b.firstEventCoord)
    || ((stageRank.get(a.name) ?? 0) - (stageRank.get(b.name) ?? 0))
    || a.name.localeCompare(b.name);

  const { byName, inDegree, adj } = buildCausalGraph(slices, edges, stageRank);
  const ready = slices.filter(s => inDegree.get(s.name) === 0).sort(compareBase);
  const ordered = [];
  const emitted = new Set();

  while (ready.length > 0) {
    const cur = ready.shift();
    ordered.push(cur);
    emitted.add(cur.name);
    for (const nextName of adj.get(cur.name)) {
      const deg = inDegree.get(nextName) - 1;
      inDegree.set(nextName, deg);
      if (deg === 0) {
        ready.push(byName.get(nextName));
        ready.sort(compareBase);
      }
    }
  }

  if (ordered.length < slices.length) {
    const rest = slices.filter(s => !emitted.has(s.name)).sort(compareBase);
    ordered.push(...rest);
  }
  return ordered;
}
