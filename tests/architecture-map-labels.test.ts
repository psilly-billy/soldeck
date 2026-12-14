import { describe, expect, test } from 'vitest';
import type { ProjectArchitecture } from '../packages/core/src/project-architecture';
import { buildVisualTopology } from '../apps/web/src/components/workspace/project-architecture-visual-model';
import { positionTopology, routeTopology } from '../apps/web/src/components/workspace/project-architecture-drawing';

interface Box { x: number; y: number; w: number; h: number }
interface Point { x: number; y: number }

/** The corner points of an SVG path made of `M`, `L` and `Q` commands (the control point of a `Q` is a corner). */
function pathPoints(path: string): Point[] {
  const numbers = path.match(/-?\d+(\.\d+)?(e-?\d+)?/g)!.map(Number);
  const points: Point[] = [];
  for (let i = 0; i + 1 < numbers.length; i += 2) points.push({ x: numbers[i]!, y: numbers[i + 1]! });
  return points;
}

function crosses(a: Point, b: Point, box: Box) {
  const inset = 1;
  return Math.min(a.x, b.x) < box.x + box.w - inset && Math.max(a.x, b.x) > box.x + inset
    && Math.min(a.y, b.y) < box.y + box.h - inset && Math.max(a.y, b.y) > box.y + inset;
}

function runsAlong(a: Point, b: Point, c: Point, d: Point) {
  const near = 4;
  const shared = (lo1: number, hi1: number, lo2: number, hi2: number) => Math.min(hi1, hi2) - Math.max(lo1, lo2);
  if (a.y === b.y && c.y === d.y && Math.abs(a.y - c.y) < near) {
    return shared(Math.min(a.x, b.x), Math.max(a.x, b.x), Math.min(c.x, d.x), Math.max(c.x, d.x)) > 0;
  }
  if (a.x === b.x && c.x === d.x && Math.abs(a.x - c.x) < near) {
    return shared(Math.min(a.y, b.y), Math.max(a.y, b.y), Math.min(c.y, d.y), Math.max(c.y, d.y)) > 0;
  }
  return false;
}

function overlaps(a: Box, b: Box) {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

/** A small environment: the internet, two services, a secret, a database, a bucket and a network. */
function environment(services: number): ProjectArchitecture {
  const nodes: ProjectArchitecture['nodes'] = [
    { id: 'internet', kind: 'internet', name: 'Internet' },
    { id: 'secret', kind: 'secret', name: 'api-key' },
    { id: 'sql', kind: 'cloud-sql', name: 'orders-db', region: 'europe-west1' },
    { id: 'files', kind: 'bucket', name: 'orders-files' },
    { id: 'network', kind: 'network', name: 'default' },
  ];
  const edges: ProjectArchitecture['edges'] = [];
  for (let i = 0; i < services; i++) {
    const id = `run-${i}`;
    nodes.push({ id, kind: 'cloud-run', name: `orders-${i}`, region: 'europe-west1' });
    edges.push(
      { from: 'internet', to: id, label: 'Configured Cloud Run endpoint', evidence: 'cloudRun.ingress + uri' },
      { from: id, to: 'secret', label: 'Secret reference', evidence: 'containers[].env[].valueSource.secretKeyRef' },
      { from: id, to: 'sql', label: 'Cloud SQL volume', evidence: 'volumes[].cloudSqlInstance.instances' },
      { from: id, to: 'files', label: 'Cloud Storage bucket', evidence: 'volumes[].gcs.bucket' },
    );
  }
  return { projectId: 'orders-prod', discoveredAt: '2026-11-30T10:00:00Z', coverage: [], nodes, edges };
}

describe('the architecture map keeps its labels readable', () => {
  for (const services of [1, 2, 3, 4]) for (const width of [348, 760, 1100]) {
    test(`${services} service(s) at ${width} px: no label lies on another label or on another line`, () => {
      const graph = buildVisualTopology(environment(services));
      expect(graph.items.length).toBeGreaterThanOrEqual(5);
      const drawing = positionTopology(graph, width);
      const drawn = routeTopology(drawing, graph.links);
      const labelled = drawn.filter(link => link.labelPoint);
      const boxes = labelled.map(link => ({ link, box: { x: link.labelPoint!.x - link.textWidth / 2, y: link.labelPoint!.y - 10, w: link.textWidth, h: 20 } }));
      const problems: string[] = [];
      for (const [i, a] of boxes.entries()) {
        for (const b of boxes.slice(i + 1)) {
          if (overlaps(a.box, b.box)) problems.push(`"${a.link.label}" ${a.link.from}->${a.link.to} on label "${b.link.label}" ${b.link.from}->${b.link.to}`);
        }
        for (const other of drawn) {
          // A line that says the same thing about the same resource may run under the label: it names both.
          if (other === a.link || (other.label === a.link.label && (other.to === a.link.to || other.from === a.link.from))) continue;
          const points = pathPoints(other.path);
          if (points.slice(1).some((point, j) => crosses(points[j]!, point, a.box))) {
            problems.push(`line ${other.from}->${other.to} crosses label "${a.link.label}" ${a.link.from}->${a.link.to}`);
          }
        }
      }
      // Two lines that mean different things never run on top of each other or close beside each other.
      for (const [i, a] of drawn.entries()) {
        for (const b of drawn.slice(i + 1)) {
          if (a.label === b.label && (a.to === b.to || a.from === b.from)) continue;
          const [pa, pb] = [pathPoints(a.path), pathPoints(b.path)];
          const along = pa.slice(1).some((p, j) => pb.slice(1).some((q, k) => runsAlong(pa[j]!, p, pb[k]!, q)));
          if (along) problems.push(`line ${a.from}->${a.to} runs along line ${b.from}->${b.to}`);
        }
      }
      expect(problems).toEqual([]);
      // Every line is drawn, and every kind of connection is still named on the drawing at least once.
      expect(drawn.length).toBe(graph.links.length);
      expect([...new Set(labelled.map(link => link.label))].sort()).toEqual([...new Set(drawn.map(link => link.label))].sort());
    });
  }
});
