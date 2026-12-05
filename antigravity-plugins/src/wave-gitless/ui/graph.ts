export interface GraphCommitInput {
  sha: string;
  parents: string[];
  isHead: boolean;
  isMerge: boolean;
}

export interface GraphNodeLayout {
  row: number;
  sha: string;
  col: number;
  colorIdx: number;
  color: string;
  isHead: boolean;
  isMerge: boolean;
  isRoot: boolean;
  parents: string[];
}

export interface GraphEdgeLayout {
  fromRow: number;
  fromCol: number;
  fromSha: string;
  laneCol: number;
  toRow: number;
  toCol: number;
  toSha: string;
  colorIdx: number;
  color: string;
  isMerge: boolean;
  isOffBottom: boolean;
  isStub?: boolean;
}

export interface CommitGraphLayout {
  nodes: GraphNodeLayout[];
  edges: GraphEdgeLayout[];
  maxCols: number;
  laneWidth: number;
  padX: number;
  width: number;
  height: number;
  rowHeight: number;
}

const LANE_COLORS = [
  'var(--lane-0, #2563eb)',
  'var(--lane-1, #059669)',
  'var(--lane-2, #7c3aed)',
  'var(--lane-3, #d97706)',
  'var(--lane-4, #db2777)',
  'var(--lane-5, #0891b2)',
  'var(--lane-6, #65a30d)',
  'var(--lane-7, #dc2626)',
];

export function laneColorByIndex(colorIdx: number): string {
  const idx = ((colorIdx % LANE_COLORS.length) + LANE_COLORS.length) % LANE_COLORS.length;
  return LANE_COLORS[idx];
}

interface PendingEdge {
  fromRow: number;
  fromCol: number;
  fromSha: string;
  colorIdx: number;
  isMerge: boolean;
}

interface ActiveLane {
  expectedSha: string;
  colorIdx: number;
  pending: PendingEdge[];
}

function pickDistinctColor(
  cursor: number,
  avoid: Set<number>,
): { colorIdx: number; nextCursor: number } {
  const n = LANE_COLORS.length;
  for (let offset = 0; offset < n; offset += 1) {
    const candidate = (cursor + offset) % n;
    if (!avoid.has(candidate)) {
      return { colorIdx: candidate, nextCursor: (candidate + 1) % n };
    }
  }
  const fallback = cursor % n;
  return { colorIdx: fallback, nextCursor: (fallback + 1) % n };
}

export interface ComputeGraphOptions {
  rowHeight?: number;
  laneWidth?: number;
  /** Set true when commits come from search/filter (sparse parent links) */
  isFiltered?: boolean;
}

/**
 * Computes a GitLens-style continuous commit graph layout:
 * - Preserves persistent branch colors across lanes (no random color flips)
 * - Keeps primary/leftmost branch spines rock-steady without rightward snaps
 * - Routes every merge-out and branch-base edge directly from exact child node to parent node
 */
export function computeCommitGraph(
  commits: GraphCommitInput[],
  options: ComputeGraphOptions = {},
): CommitGraphLayout {
  const rowHeight = options.rowHeight ?? 34;
  const baseLaneWidth = options.laneWidth ?? 15;
  const isFiltered = Boolean(options.isFiltered);

  const rowIndexBySha = new Map<string, number>();
  for (let i = 0; i < commits.length; i += 1) {
    rowIndexBySha.set(commits[i].sha, i);
  }

  const lanes: Array<ActiveLane | null> = [];
  const nodes: GraphNodeLayout[] = [];
  const edges: GraphEdgeLayout[] = [];
  let maxCols = 1;
  let colorCursor = 0;

  for (let r = 0; r < commits.length; r += 1) {
    const commit = commits[r];

    // 1. Find all active lanes expecting this commit
    const matchingCols: number[] = [];
    for (let i = 0; i < lanes.length; i += 1) {
      if (lanes[i]?.expectedSha === commit.sha) {
        matchingCols.push(i);
      }
    }

    let col: number;
    let colorIdx: number;
    const convergedCols = new Set<number>();

    if (matchingCols.length > 0) {
      // Anchor on leftmost expecting lane so primary spines (e.g. master/HEAD) stay straight
      col = matchingCols[0];
      colorIdx = lanes[col]!.colorIdx;
      for (let k = 1; k < matchingCols.length; k += 1) {
        convergedCols.add(matchingCols[k]);
      }
    } else {
      // Brand new branch tip: claim leftmost empty slot or append
      const emptyIdx = lanes.indexOf(null);
      col = emptyIdx >= 0 ? emptyIdx : lanes.length;
      if (r === 0 && col === 0) {
        colorIdx = 0;
        colorCursor = 1;
      } else {
        const avoid = new Set<number>();
        if (col > 0 && lanes[col - 1]) avoid.add(lanes[col - 1]!.colorIdx);
        if (col + 1 < lanes.length && lanes[col + 1]) avoid.add(lanes[col + 1]!.colorIdx);
        const picked = pickDistinctColor(colorCursor, avoid);
        colorIdx = picked.colorIdx;
        colorCursor = picked.nextCursor;
      }
      if (col === lanes.length) {
        lanes.push(null);
      }
    }

    // 2. Finalize all incoming edges arriving at this commit node
    for (const c of matchingCols) {
      const lane = lanes[c];
      if (!lane) continue;
      for (const pe of lane.pending) {
        edges.push({
          fromRow: pe.fromRow,
          fromCol: pe.fromCol,
          fromSha: pe.fromSha,
          laneCol: c,
          toRow: r,
          toCol: col,
          toSha: commit.sha,
          colorIdx: pe.colorIdx,
          color: laneColorByIndex(pe.colorIdx),
          isMerge: pe.isMerge,
          isOffBottom: false,
        });
      }
      lanes[c] = null;
    }

    nodes.push({
      row: r,
      sha: commit.sha,
      col,
      colorIdx,
      color: laneColorByIndex(colorIdx),
      isHead: commit.isHead,
      isMerge: commit.isMerge || commit.parents.length > 1,
      isRoot: commit.parents.length === 0,
      parents: commit.parents,
    });

    maxCols = Math.max(maxCols, col + 1);

    // 3. Wire outgoing edges to parent commits
    if (commit.parents.length > 0) {
      const firstParent = commit.parents[0];
      const firstParentVisible = rowIndexBySha.has(firstParent);

      if (isFiltered && !firstParentVisible) {
        // In filtered/search view, avoid spanning dozens of dangling lanes for hidden parents
        edges.push({
          fromRow: r,
          fromCol: col,
          fromSha: commit.sha,
          laneCol: col,
          toRow: r,
          toCol: col,
          toSha: firstParent,
          colorIdx,
          color: laneColorByIndex(colorIdx),
          isMerge: false,
          isOffBottom: false,
          isStub: true,
        });
      } else {
        lanes[col] = {
          expectedSha: firstParent,
          colorIdx,
          pending: [
            {
              fromRow: r,
              fromCol: col,
              fromSha: commit.sha,
              colorIdx,
              isMerge: false,
            },
          ],
        };
      }

      // Secondary parents (merge sources)
      for (let pIdx = 1; pIdx < commit.parents.length; pIdx += 1) {
        const parentSha = commit.parents[pIdx];
        const parentVisible = rowIndexBySha.has(parentSha);
        if (isFiltered && !parentVisible) {
          continue;
        }

        // Reuse an already-active lane expecting this exact parent (forms clean GitLens merge ladder!)
        const existingCol = lanes.findIndex((l) => l !== null && l.expectedSha === parentSha);
        if (existingCol >= 0) {
          const targetLane = lanes[existingCol]!;
          targetLane.pending.push({
            fromRow: r,
            fromCol: col,
            fromSha: commit.sha,
            colorIdx: targetLane.colorIdx,
            isMerge: true,
          });
          maxCols = Math.max(maxCols, existingCol + 1);
        } else {
          // Prefer opening merged branch to the right of current spine, skipping just-converged slots to avoid >< pinches
          let freeCol = -1;
          for (let i = col + 1; i < lanes.length; i += 1) {
            if (lanes[i] === null && !convergedCols.has(i)) {
              freeCol = i;
              break;
            }
          }
          if (freeCol < 0) {
            for (let i = 0; i < lanes.length; i += 1) {
              if (lanes[i] === null && !convergedCols.has(i)) {
                freeCol = i;
                break;
              }
            }
          }
          if (freeCol < 0) {
            freeCol = lanes.length;
            lanes.push(null);
          }

          const avoid = new Set<number>([colorIdx]);
          if (freeCol > 0 && lanes[freeCol - 1]) avoid.add(lanes[freeCol - 1]!.colorIdx);
          if (freeCol + 1 < lanes.length && lanes[freeCol + 1]) avoid.add(lanes[freeCol + 1]!.colorIdx);
          const picked = pickDistinctColor(colorCursor, avoid);
          colorCursor = picked.nextCursor;

          lanes[freeCol] = {
            expectedSha: parentSha,
            colorIdx: picked.colorIdx,
            pending: [
              {
                fromRow: r,
                fromCol: col,
                fromSha: commit.sha,
                colorIdx: picked.colorIdx,
                isMerge: true,
              },
            ],
          };
          maxCols = Math.max(maxCols, freeCol + 1);
        }
      }
    }

    // Trim trailing empty slots
    while (lanes.length > 0 && lanes[lanes.length - 1] === null) {
      lanes.pop();
    }
    maxCols = Math.max(maxCols, lanes.length);
  }

  // 4. Finalize edges continuing past the bottom of the currently loaded list
  for (let c = 0; c < lanes.length; c += 1) {
    const lane = lanes[c];
    if (!lane) continue;
    for (const pe of lane.pending) {
      edges.push({
        fromRow: pe.fromRow,
        fromCol: pe.fromCol,
        fromSha: pe.fromSha,
        laneCol: c,
        toRow: commits.length,
        toCol: c,
        toSha: lane.expectedSha,
        colorIdx: pe.colorIdx,
        color: laneColorByIndex(pe.colorIdx),
        isMerge: pe.isMerge,
        isOffBottom: true,
      });
    }
  }

  // Responsive lane width so typical graphs (<=12 lanes) look spacious like GitLens,
  // while huge concurrent graphs stay compact without crushing dots together.
  const effectiveLaneWidth =
    maxCols <= 12
      ? baseLaneWidth
      : maxCols <= 20
        ? 12
        : Math.max(8, Math.min(12, Math.floor(230 / Math.max(1, maxCols - 1))));
  const padX = effectiveLaneWidth < 11 ? 9 : 12;
  const width = Math.max(32, Math.ceil(padX * 2 + Math.max(0, maxCols - 1) * effectiveLaneWidth + 4));
  const height = commits.length * rowHeight;

  return {
    nodes,
    edges,
    maxCols,
    laneWidth: effectiveLaneWidth,
    padX,
    width,
    height,
    rowHeight,
  };
}

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

interface EdgePathResult {
  mainD: string;
  casingDs: string[];
}

function buildEdgePath(
  edge: GraphEdgeLayout,
  layout: CommitGraphLayout,
  conflictTopSide: Set<string>,
  conflictBotSide: Set<string>,
): EdgePathResult {
  const { padX, laneWidth, rowHeight, height } = layout;
  const xOf = (c: number) => padX + c * laneWidth;
  const cyOf = (r: number) => r * rowHeight + rowHeight / 2;

  const xFrom = xOf(edge.fromCol);
  const xLane = xOf(edge.laneCol);
  const xTo = xOf(edge.toCol);
  const yFrom = cyOf(edge.fromRow);
  const yTo = edge.isOffBottom ? height : cyOf(edge.toRow);

  if (edge.isStub) {
    const yEnd = Math.min(height, yFrom + 13);
    return { mainD: `M ${fmt(xFrom)} ${fmt(yFrom)} L ${fmt(xFrom)} ${fmt(yEnd)}`, casingDs: [] };
  }

  // 1. Pure straight vertical rail
  if (edge.fromCol === edge.laneCol && edge.laneCol === edge.toCol) {
    return {
      mainD: `M ${fmt(xFrom)} ${fmt(yFrom)} L ${fmt(xFrom)} ${fmt(yTo)}`,
      casingDs: [],
    };
  }

  const cornerR = Math.min(8.5, laneWidth * 0.56, rowHeight * 0.28);
  const casingDs: string[] = [];

  // 2. Top bend only (Merge-out: leaves horizontally from child node, rounds 90 deg down into lane)
  if (edge.fromCol !== edge.laneCol && edge.laneCol === edge.toCol) {
    const dir = xLane > xFrom ? 1 : -1;
    const dx = Math.abs(xLane - xFrom);
    const dy = Math.max(2, yTo - yFrom);
    const r = Math.min(cornerR, dx * 0.5, dy * 0.45);
    const sideKey = `${edge.fromRow}:${dir > 0 ? 'R' : 'L'}`;
    const hasConflict = conflictTopSide.has(sideKey);

    if (!hasConflict) {
      const mainD =
        `M ${fmt(xFrom)} ${fmt(yFrom)} ` +
        `L ${fmt(xLane - dir * r)} ${fmt(yFrom)} ` +
        `Q ${fmt(xLane)} ${fmt(yFrom)} ${fmt(xLane)} ${fmt(yFrom + r)} ` +
        `L ${fmt(xLane)} ${fmt(yTo)}`;
      if (Math.abs(edge.laneCol - edge.fromCol) >= 1) {
        const cStart = xFrom + dir * Math.min(4.8, dx * 0.35);
        casingDs.push(
          `M ${fmt(cStart)} ${fmt(yFrom)} ` +
            `L ${fmt(xLane - dir * r)} ${fmt(yFrom)} ` +
            `Q ${fmt(xLane)} ${fmt(yFrom)} ${fmt(xLane)} ${fmt(yFrom + r)}`,
        );
      }
      return { mainD, casingDs };
    }

    const yOff = Math.min(4.5, dy * 0.18);
    const yBar = yFrom + yOff;
    const lead = Math.min(6, dx * 0.38);
    const r2 = Math.min(r, Math.max(2, dx - lead));
    const mainD =
      `M ${fmt(xFrom)} ${fmt(yFrom)} ` +
      `Q ${fmt(xFrom + dir * (lead * 0.35))} ${fmt(yBar)} ${fmt(xFrom + dir * lead)} ${fmt(yBar)} ` +
      `L ${fmt(xLane - dir * r2)} ${fmt(yBar)} ` +
      `Q ${fmt(xLane)} ${fmt(yBar)} ${fmt(xLane)} ${fmt(yBar + r2)} ` +
      `L ${fmt(xLane)} ${fmt(yTo)}`;
    casingDs.push(
      `M ${fmt(xFrom + dir * lead)} ${fmt(yBar)} ` +
        `L ${fmt(xLane - dir * r2)} ${fmt(yBar)} ` +
        `Q ${fmt(xLane)} ${fmt(yBar)} ${fmt(xLane)} ${fmt(yBar + r2)}`,
    );
    return { mainD, casingDs };
  }

  // 3. Bottom bend only (Branch-base / Converge-in: drops vertically, rounds 90 deg horizontally into parent node)
  if (edge.fromCol === edge.laneCol && edge.laneCol !== edge.toCol) {
    const dir = xTo > xLane ? 1 : -1;
    const dx = Math.abs(xTo - xLane);
    const dy = Math.max(2, yTo - yFrom);
    const r = Math.min(cornerR, dx * 0.5, dy * 0.45);
    // Incoming from laneCol toward toCol arrives on side (-dir) of toCol
    const sideKey = `${edge.toRow}:${dir > 0 ? 'L' : 'R'}`;
    const hasConflict = conflictBotSide.has(sideKey);

    if (!hasConflict) {
      const mainD =
        `M ${fmt(xLane)} ${fmt(yFrom)} ` +
        `L ${fmt(xLane)} ${fmt(yTo - r)} ` +
        `Q ${fmt(xLane)} ${fmt(yTo)} ${fmt(xLane + dir * r)} ${fmt(yTo)} ` +
        `L ${fmt(xTo)} ${fmt(yTo)}`;
      if (Math.abs(edge.toCol - edge.laneCol) >= 1) {
        const cEnd = xTo - dir * Math.min(4.8, dx * 0.35);
        casingDs.push(
          `M ${fmt(xLane)} ${fmt(yTo - r)} ` +
            `Q ${fmt(xLane)} ${fmt(yTo)} ${fmt(xLane + dir * r)} ${fmt(yTo)} ` +
            `L ${fmt(cEnd)} ${fmt(yTo)}`,
        );
      }
      return { mainD, casingDs };
    }

    const yOff = Math.min(4.5, dy * 0.18);
    const yBar = yTo - yOff;
    const tail = Math.min(6, dx * 0.38);
    const r2 = Math.min(r, Math.max(2, dx - tail));
    const mainD =
      `M ${fmt(xLane)} ${fmt(yFrom)} ` +
      `L ${fmt(xLane)} ${fmt(yBar - r2)} ` +
      `Q ${fmt(xLane)} ${fmt(yBar)} ${fmt(xLane + dir * r2)} ${fmt(yBar)} ` +
      `L ${fmt(xTo - dir * tail)} ${fmt(yBar)} ` +
      `Q ${fmt(xTo - dir * (tail * 0.35))} ${fmt(yBar)} ${fmt(xTo)} ${fmt(yTo)}`;
    casingDs.push(
      `M ${fmt(xLane)} ${fmt(yBar - r2)} ` +
        `Q ${fmt(xLane)} ${fmt(yBar)} ${fmt(xLane + dir * r2)} ${fmt(yBar)} ` +
        `L ${fmt(xTo - dir * tail)} ${fmt(yBar)}`,
    );
    return { mainD, casingDs };
  }

  // 4. Both top and bottom bends
  const dirTop = xLane > xFrom ? 1 : -1;
  const dirBot = xTo > xLane ? 1 : -1;
  const dxTop = Math.abs(xLane - xFrom);
  const dxBot = Math.abs(xTo - xLane);
  const dy = Math.max(4, yTo - yFrom);
  const rTop = Math.min(cornerR, dxTop * 0.5, dy * 0.34);
  const rBot = Math.min(cornerR, dxBot * 0.5, dy * 0.34);

  const mainD =
    `M ${fmt(xFrom)} ${fmt(yFrom)} ` +
    `L ${fmt(xLane - dirTop * rTop)} ${fmt(yFrom)} ` +
    `Q ${fmt(xLane)} ${fmt(yFrom)} ${fmt(xLane)} ${fmt(yFrom + rTop)} ` +
    `L ${fmt(xLane)} ${fmt(yTo - rBot)} ` +
    `Q ${fmt(xLane)} ${fmt(yTo)} ${fmt(xLane + dirBot * rBot)} ${fmt(yTo)} ` +
    `L ${fmt(xTo)} ${fmt(yTo)}`;

  casingDs.push(
    `M ${fmt(xFrom + dirTop * Math.min(4.8, dxTop * 0.35))} ${fmt(yFrom)} ` +
      `L ${fmt(xLane - dirTop * rTop)} ${fmt(yFrom)} ` +
      `Q ${fmt(xLane)} ${fmt(yFrom)} ${fmt(xLane)} ${fmt(yFrom + rTop)}`,
  );
  casingDs.push(
    `M ${fmt(xLane)} ${fmt(yTo - rBot)} ` +
      `Q ${fmt(xLane)} ${fmt(yTo)} ${fmt(xLane + dirBot * rBot)} ${fmt(yTo)} ` +
      `L ${fmt(xTo - dirBot * Math.min(4.8, dxBot * 0.35))} ${fmt(yTo)}`,
  );

  return { mainD, casingDs };
}

/**
 * Renders the entire commit graph as a single seamless, continuous GitLens-style SVG canvas.
 * Layers:
 *  1. Straight vertical branch spines
 *  2. Curved merge/fork rails with crisp background crossing halos (subway-map bridge cutouts)
 *  3. Commit nodes (HEAD target ring, Merge hollow-core ring, Normal solid dot with halo)
 */
export function renderCommitGraphSvg(layout: CommitGraphLayout): string {
  const { nodes, edges, width, height, padX, laneWidth, rowHeight } = layout;
  if (nodes.length === 0) return '';

  const compact = laneWidth < 11;
  const strokeW = compact ? 1.6 : 2.05;
  const casingW = strokeW + (compact ? 2.4 : 3.2);

  // Detect rows where BOTH an incoming converge AND an outgoing merge share the same horizontal side
  const outSides = new Set<string>();
  const inSides = new Set<string>();
  for (const e of edges) {
    if (e.fromCol !== e.laneCol) {
      outSides.add(`${e.fromRow}:${e.laneCol > e.fromCol ? 'R' : 'L'}`);
    }
    if (!e.isOffBottom && e.laneCol !== e.toCol) {
      inSides.add(`${e.toRow}:${e.laneCol > e.toCol ? 'R' : 'L'}`);
    }
  }
  const conflictSide = new Set<string>();
  for (const key of outSides) {
    if (inSides.has(key)) conflictSide.add(key);
  }

  const straightParts: string[] = [];
  const curvedParts: string[] = [];
  const offBottomStraightParts: string[] = [];
  const offBottomCurvedParts: string[] = [];

  // Sort curved edges so longer horizontal spans draw beneath shorter ones (clean trunk branching)
  const sortedEdges = [...edges].sort((a, b) => {
    const spanA = Math.abs(a.laneCol - a.fromCol) + Math.abs(a.toCol - a.laneCol);
    const spanB = Math.abs(b.laneCol - b.fromCol) + Math.abs(b.toCol - b.laneCol);
    return spanB - spanA;
  });

  for (const edge of sortedEdges) {
    const { mainD, casingDs } = buildEdgePath(edge, layout, conflictSide, conflictSide);
    const isStraight = edge.fromCol === edge.laneCol && edge.laneCol === edge.toCol;
    const edgeKind = edge.isMerge ? 'merge' : 'primary';
    const dataAttrs = `data-from="${edge.fromSha}" data-to="${edge.toSha}" data-edge="${edgeKind}"`;

    if (edge.isStub) {
      straightParts.push(
        `<path class="graph-edge graph-edge-stub" ${dataAttrs} d="${mainD}" stroke="${edge.color}" stroke-width="${fmt(strokeW)}" stroke-dasharray="2.5 2.5" stroke-opacity="0.55"/>`,
      );
      continue;
    }

    const bucket = isStraight
      ? edge.isOffBottom
        ? offBottomStraightParts
        : straightParts
      : edge.isOffBottom
        ? offBottomCurvedParts
        : curvedParts;

    // Draw background halo casing right underneath crossing horizontal elbows
    for (const cD of casingDs) {
      bucket.push(
        `<path class="graph-edge-casing" ${dataAttrs} d="${cD}" stroke-width="${fmt(casingW)}"/>`,
      );
    }

    const extraCls = edge.isMerge ? ' graph-edge-merge' : ' graph-edge-primary';
    bucket.push(
      `<path class="graph-edge${extraCls}" ${dataAttrs} d="${mainD}" stroke="${edge.color}" stroke-width="${fmt(strokeW)}"/>`,
    );
  }

  // Render commit nodes on top
  const nodeParts: string[] = [];
  const haloR = compact ? 1.3 : 1.75;
  for (const node of nodes) {
    const cx = fmt(padX + node.col * laneWidth);
    const cy = fmt(node.row * rowHeight + rowHeight / 2);
    const cls = `graph-node${node.isHead ? ' is-head' : ''}${node.isMerge ? ' is-merge' : ''}`;

    if (node.isHead) {
      const outerR = compact ? 4.4 : 5.4;
      const glowR = compact ? 6.8 : 8.4;
      const coreR = compact ? 1.8 : 2.35;
      nodeParts.push(
        `<g class="${cls}" data-sha="${node.sha}" style="--node-color:${node.color}">` +
          `<circle class="graph-node-glow" cx="${cx}" cy="${cy}" r="${glowR}" fill="${node.color}"/>` +
          `<circle class="graph-node-halo" cx="${cx}" cy="${cy}" r="${fmt(outerR + haloR)}" fill="var(--graph-surface, var(--panel-bg))"/>` +
          `<circle class="graph-node-ring" cx="${cx}" cy="${cy}" r="${outerR}" fill="var(--graph-surface, var(--panel-bg))" stroke="${node.color}" stroke-width="${compact ? 1.9 : 2.3}"/>` +
          `<circle class="graph-node-core" cx="${cx}" cy="${cy}" r="${coreR}" fill="${node.color}"/>` +
          `</g>`,
      );
    } else if (node.isMerge) {
      // GitLens signature merge node: crisp hollow ring with clean background fill
      const outerR = compact ? 3.8 : 4.7;
      const innerR = compact ? 1.3 : 1.65;
      nodeParts.push(
        `<g class="${cls}" data-sha="${node.sha}" style="--node-color:${node.color}">` +
          `<circle class="graph-node-halo" cx="${cx}" cy="${cy}" r="${fmt(outerR + haloR)}" fill="var(--graph-surface, var(--panel-bg))"/>` +
          `<circle class="graph-node-ring" cx="${cx}" cy="${cy}" r="${outerR}" fill="var(--graph-surface, var(--panel-bg))" stroke="${node.color}" stroke-width="${compact ? 1.75 : 2.1}"/>` +
          `<circle class="graph-node-merge-dot" cx="${cx}" cy="${cy}" r="${innerR}" fill="${node.color}"/>` +
          `</g>`,
      );
    } else if (node.isRoot) {
      const sz = compact ? 5.6 : 6.8;
      const half = sz / 2;
      const rx = fmt(padX + node.col * laneWidth - half);
      const ry = fmt(node.row * rowHeight + rowHeight / 2 - half);
      nodeParts.push(
        `<g class="${cls}" data-sha="${node.sha}" style="--node-color:${node.color}">` +
          `<rect class="graph-node-halo" x="${fmt(padX + node.col * laneWidth - half - 1.4)}" y="${fmt(node.row * rowHeight + rowHeight / 2 - half - 1.4)}" width="${fmt(sz + 2.8)}" height="${fmt(sz + 2.8)}" rx="2.5" fill="var(--graph-surface, var(--panel-bg))"/>` +
          `<rect class="graph-node-dot" x="${rx}" y="${ry}" width="${sz}" height="${sz}" rx="1.6" fill="${node.color}"/>` +
          `</g>`,
      );
    } else {
      const dotR = compact ? 3.0 : 3.75;
      nodeParts.push(
        `<g class="${cls}" data-sha="${node.sha}" style="--node-color:${node.color}">` +
          `<circle class="graph-node-halo" cx="${cx}" cy="${cy}" r="${fmt(dotR + haloR)}" fill="var(--graph-surface, var(--panel-bg))"/>` +
          `<circle class="graph-node-dot" cx="${cx}" cy="${cy}" r="${dotR}" fill="${node.color}"/>` +
          `</g>`,
      );
    }
  }

  const fadeStart = Math.max(0, height - 22);
  const hasOffBottom = offBottomStraightParts.length > 0 || offBottomCurvedParts.length > 0;
  const defs = hasOffBottom
    ? `<defs>` +
      `<linearGradient id="gitlessTailGrad" gradientUnits="userSpaceOnUse" x1="0" y1="${fadeStart}" x2="0" y2="${height}">` +
      `<stop offset="0%" stop-color="#ffffff" stop-opacity="1"/>` +
      `<stop offset="100%" stop-color="#ffffff" stop-opacity="0.12"/>` +
      `</linearGradient>` +
      `<mask id="gitlessTailMask" maskUnits="userSpaceOnUse" x="0" y="0" width="${width}" height="${height}">` +
      `<rect x="0" y="0" width="${width}" height="${fadeStart}" fill="#ffffff"/>` +
      `<rect x="0" y="${fadeStart}" width="${width}" height="${height - fadeStart}" fill="url(#gitlessTailGrad)"/>` +
      `</mask>` +
      `</defs>`
    : '';

  const offBottomLayer = hasOffBottom
    ? `<g class="graph-layer-offbottom" mask="url(#gitlessTailMask)">${offBottomStraightParts.join('')}${offBottomCurvedParts.join('')}</g>`
    : '';

  return (
    `<svg class="graph-canvas" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">` +
    defs +
    `<g class="graph-layer-straight">${straightParts.join('')}</g>` +
    offBottomLayer +
    `<g class="graph-layer-curved">${curvedParts.join('')}</g>` +
    `<g class="graph-layer-nodes">${nodeParts.join('')}</g>` +
    `</svg>`
  );
}
