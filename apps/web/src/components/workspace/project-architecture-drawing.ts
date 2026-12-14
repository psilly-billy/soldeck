import type { MapItem, VisualLink, VisualTopology } from './project-architecture-visual-model';

interface Point { x: number; y: number }
export interface MapRect extends Point { w: number; h: number }
export interface MapPlacement extends MapRect { item: MapItem }
interface MapSubnet extends MapRect { header: MapPlacement; members: MapPlacement[] }
interface MapNetwork extends MapRect { header: MapPlacement; members: MapPlacement[]; subnets: MapSubnet[]; inventory?: MapPlacement }

function place(item: MapItem, x: number, y: number, w: number, h: number): MapPlacement {
  return { item, x, y, w, h };
}

function linkedItems(items: MapItem[], topology: VisualTopology) {
  const linked = new Set(topology.links.flatMap(link => [link.from, link.to]));
  return items.sort((a, b) => Number(linked.has(b.id)) - Number(linked.has(a.id)));
}

export function positionTopology(topology: VisualTopology, width: number, inventoryId?: string) {
  const compact = width < 710;
  const pad = compact ? 12 : 24;
  const outsideWidth = compact ? 0 : width < 900 ? 96 : 125;
  const project: MapRect = { x: pad + outsideWidth, y: compact ? 122 : 30,
    w: width - 2 * (pad + outsideWidth), h: 0 };
  const columns = (zone: MapItem['zone']) => linkedItems(topology.items.filter(item => item.zone === zone), topology);
  const external = columns('outside');
  const internet = external.find(item => item.kind === 'internet');
  if (compact && !internet) project.y = 20;
  const peers = external.filter(item => item !== internet);
  const entry = columns('entry');
  const workloads = columns('workloads');
  const data = columns('data');
  const other = columns('other');
  const splitData = !compact && data.length > 3 && workloads.length === 0
    ? [data.filter((_, index) => index % 2 === 0), data.filter((_, index) => index % 2 === 1)] : [data];
  const serviceColumns = [entry, workloads, ...splitData, other].filter(column => column.length > 0);
  const services: MapPlacement[] = [];
  const outside: MapPlacement[] = [];
  const networks: MapNetwork[] = [];
  const inset = compact ? 16 : 24;
  const appLeft = project.x + inset;
  const appWidth = project.w - 2 * inset;
  const appTop = project.y + (compact ? 60 : 70);
  const itemHeight = compact ? 86 : 106;
  const itemGap = compact ? 48 : 26;
  const hasServices = serviceColumns.length > 0;

  let cursor = appTop;
  if (compact) {
    for (const column of serviceColumns) {
      const paired = column === data || column === other;
      const cells = paired && column.length > 1 ? 2 : 1;
      const gap = 36;
      const cellWidth = Math.min(156, (appWidth - (cells - 1) * gap) / cells);
      for (const [index, item] of column.entries()) {
        const cell = index % cells;
        const row = Math.floor(index / cells);
        const used = Math.min(cells, column.length - row * cells);
        const left = project.x + (project.w - used * cellWidth - (used - 1) * gap) / 2;
        services.push(place(item, left + cell * (cellWidth + gap), cursor + row * (itemHeight + itemGap), cellWidth, itemHeight));
      }
      cursor += Math.ceil(column.length / cells) * (itemHeight + itemGap);
    }
    if (hasServices) cursor -= 16;
  } else {
    // Columns that many lines cross between get a wider gap, so the lines' labels have room there.
    const crowded = topology.links.length > topology.items.length;
    const gap = Math.min(crowded ? 170 : 103, Math.max(37, (appWidth - 102 * serviceColumns.length) / Math.max(1, serviceColumns.length - 1)));
    const slots = Math.max(1, serviceColumns.length);
    const cellWidth = Math.min(158, (appWidth - (slots - 1) * gap) / slots);
    const residue = appWidth - (slots * cellWidth + (slots - 1) * gap);
    for (const [columnIndex, column] of serviceColumns.entries()) {
      for (const [index, item] of column.entries()) {
        services.push(place(item, appLeft + residue / 2 + columnIndex * (cellWidth + gap),
          appTop + index * (itemHeight + itemGap), cellWidth, itemHeight));
      }
    }
    if (hasServices) cursor += Math.max(...serviceColumns.map(column => column.length)) * (itemHeight + itemGap) + 3;
  }

  if (internet) {
    outside.push(compact
      ? place(internet, width / 2 - 59, 12, 118, 73)
      : place(internet, pad / 2, appTop + 3, outsideWidth - 10, 92));
  }

  const networkItems = topology.items.filter(item => item.kind === 'network');
  for (const network of networkItems) {
    const items = topology.items.filter(item => item.networkId === network.id && item !== network);
    const netX = appLeft;
    const netY = cursor;
    const netWidth = appWidth;
    const netInset = compact ? 10 : 15;
    const netTop = netY + 50;
    const header = place(network, netX + 10, netY + 6, Math.min(285, netWidth - 20), 37);
    const subnets: MapSubnet[] = [];
    const members: MapPlacement[] = [];
    const subnetItems = items.filter(item => item.kind === 'subnet' && items.some(child => child.subnetId === item.id));
    const standalone = items.filter(item => !subnetItems.includes(item) && !item.subnetId)
      .sort((a, b) => Number(Boolean(a.node)) - Number(Boolean(b.node)));
    const columns = Math.max(1, Math.floor((netWidth - 2 * netInset) / (compact ? 104 : 134)));
    const gap = compact ? 10 : 18;
    const networkItemWidth = (netWidth - 2 * netInset - (columns - 1) * gap) / columns;
    const networkItemHeight = compact ? 67 : 79;
    for (const [index, item] of standalone.entries()) {
      const row = Math.floor(index / columns);
      const col = index % columns;
      members.push(place(item, netX + netInset + col * (networkItemWidth + gap),
        netTop + row * (networkItemHeight + gap), networkItemWidth, networkItemHeight));
    }
    let subnetTop = netTop + Math.ceil(standalone.length / columns) * (networkItemHeight + gap);
    const subnetColumns = Math.max(1, Math.min(subnetItems.length, Math.floor((netWidth - 2 * netInset) / (compact ? 152 : 200))));
    const subnetWidth = (netWidth - 2 * netInset - (subnetColumns - 1) * gap) / subnetColumns;
    for (let start = 0; start < subnetItems.length; start += subnetColumns) {
      const row = subnetItems.slice(start, start + subnetColumns);
      let rowHeight = 0;
      for (const [index, item] of row.entries()) {
        const x = netX + netInset + index * (subnetWidth + gap);
        const children = items.filter(child => child.subnetId === item.id);
        const height = 47 + children.length * (networkItemHeight + 8);
        subnets.push({ x, y: subnetTop, w: subnetWidth, h: height,
          header: place(item, x + 5, subnetTop + 4, subnetWidth - 10, 36),
          members: children.map((child, i) => place(child, x + 6, subnetTop + 42 + i * (networkItemHeight + 8),
            subnetWidth - 12, networkItemHeight)) });
        rowHeight = Math.max(rowHeight, height);
      }
      subnetTop += rowHeight + gap;
    }
    const inventoryItem = items.find(item => item.id === inventoryId);
    const inventoryHeight = inventoryItem && Math.min(compact ? 350 : 382, 110 + inventoryItem.members.length * 94);
    const inventory = inventoryItem && inventoryHeight
      ? place(inventoryItem, netX + netInset, subnetTop + 3, netWidth - 2 * netInset, inventoryHeight) : undefined;
    const height = Math.max(65, subnetTop - netY + (inventory ? inventory.h + 3 + netInset : 3));
    networks.push({ x: netX, y: netY, w: netWidth, h: height, header, members, subnets, inventory });
    cursor = netY + height + (compact ? 14 : 16);
  }
  project.h = Math.max(compact ? 132 : 220, cursor - project.y + (networkItems.length ? 0 : 12));

  const externalWidth = compact ? Math.min(144, (width - 54) / 2) : outsideWidth - 10;
  for (const [index, peer] of peers.entries()) {
    const [x, y] = compact
      ? [width / 2 - externalWidth / 2 + (peers.length === 1 ? 0 : (index % 2 ? 1 : -1) * (externalWidth + 22) / 2),
        project.y + project.h + 44 + Math.floor(index / 2) * 94]
      : [width - pad / 2 - externalWidth, Math.max(appTop + 25, (networks[0]?.y ?? appTop) + 20) + index * 95];
    outside.push(place(peer, x, y, externalWidth, 74));
  }
  const positions = new Map([...outside, ...services, ...networks.flatMap(network => [network.header, ...network.members,
    ...network.subnets.flatMap(subnet => [subnet.header, ...subnet.members])])].map(position => [position.item.id, position]));
  const height = Math.max(project.y + project.h, ...outside.map(item => item.y + item.h)) + pad;
  return { width, height, compact, project, networks, services, outside, positions };
}

type MapDrawing = ReturnType<typeof positionTopology>;
type Port = 'top' | 'right' | 'bottom' | 'left';
const offsets: Record<Port, Point> = { top: { x: 0, y: -1 }, right: { x: 1, y: 0 },
  bottom: { x: 0, y: 1 }, left: { x: -1, y: 0 } };

function port(rect: MapRect, side: Port, offset: number, lateral: number): Point {
  const direction = offsets[side];
  return { x: rect.x + rect.w / 2 + direction.x * (rect.w / 2 + offset) + Math.abs(direction.y) * lateral,
    y: rect.y + rect.h / 2 + direction.y * (rect.h / 2 + offset) + Math.abs(direction.x) * lateral };
}

function connectionPort(placement: MapPlacement, compact: boolean, side: Port, distance: number, lateral: number) {
  const { item } = placement;
  if (item.zone === 'network' || side === 'bottom') return port(placement, side, distance, lateral);
  const glyph = compact ? 43 : 57;
  const copyHeight = item.kind === 'internet' ? 21 : item.zone === 'workloads' && item.node?.region ? 44 : 32;
  return port({ x: placement.x + (placement.w - glyph) / 2, y: placement.y + Math.max(1, (placement.h - glyph - copyHeight) / 2),
    w: glyph, h: glyph }, side, distance, lateral);
}

function intersects(a: Point, b: Point, rect: MapRect) {
  const loX = Math.min(a.x, b.x);
  const hiX = Math.max(a.x, b.x);
  const loY = Math.min(a.y, b.y);
  const hiY = Math.max(a.y, b.y);
  return loX < rect.x + rect.w + 3 && hiX > rect.x - 3 && loY < rect.y + rect.h + 3 && hiY > rect.y - 3;
}

function segmentLength(a: Point, b: Point) {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

function simplify(points: Point[]) {
  return points.filter((point, index) => {
    const before = points[index - 1];
    const after = points[index + 1];
    return !before || !after || segmentLength(before, point) + segmentLength(point, after) !== segmentLength(before, after)
      || ((point.x !== before.x || point.x !== after.x) && (point.y !== before.y || point.y !== after.y));
  });
}

function roundedPath(points: Point[]) {
  let path = `M ${points[0].x} ${points[0].y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [previous, current, next] = [points[i - 1], points[i], points[i + 1]];
    const radius = Math.min(9, segmentLength(previous, current) / 2, segmentLength(current, next) / 2);
    const near = (toward: Point) => `${current.x + Math.sign(toward.x - current.x) * radius} ${current.y + Math.sign(toward.y - current.y) * radius}`;
    path += ` L ${near(previous)} Q ${current.x} ${current.y} ${near(next)}`;
  }
  const end = points.at(-1)!;
  return path + ` L ${end.x} ${end.y}`;
}

interface Label { labelPoint: Point | undefined; textWidth: number }

/** Two stretches that lie on top of each other or close beside each other, in the same direction. */
function runsAlong(a: Point, b: Point, c: Point, d: Point) {
  const near = 5;
  if (a.y === b.y && c.y === d.y) {
    return Math.abs(a.y - c.y) < near && Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)) - Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x)) > 0;
  }
  if (a.x === b.x && c.x === d.x) {
    return Math.abs(a.x - c.x) < near && Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y)) - Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y)) > 0;
  }
  return false;
}

export function routeTopology(drawing: MapDrawing, links: VisualLink[]) {
  const inventoryRects = drawing.networks.flatMap(network => network.inventory ? [network.inventory] : []);
  const rects = [...drawing.positions.values(), ...inventoryRects];
  // Symbol buttons include generous hit areas. Labels may use the empty space
  // beside their icons, while keeping both the icon and its caption clear.
  const labelObstacles = rects.flatMap(placement => {
    if (placement.item.zone === 'network') return [placement];
    const glyph = drawing.compact ? 43 : 57;
    const copyHeight = placement.item.kind === 'internet' ? 21
      : placement.item.zone === 'workloads' && placement.item.node?.region ? 44 : 32;
    const y = placement.y + Math.max(1, (placement.h - glyph - copyHeight) / 2);
    return [
      { x: placement.x + (placement.w - glyph) / 2, y, w: glyph, h: glyph },
      { x: placement.x, y: y + glyph, w: placement.w, h: copyHeight },
    ];
  });
  const denselyPlaced = rects.length > 150;
  const labelsFirst = [...links].sort((a, b) => Number(b.tone === 'public' || b.tone === 'data') - Number(a.tone === 'public' || a.tone === 'data'));
  const usedPorts = new Map<string, number>();
  // Lines that say the same thing about the same resource ("Uses secret" from two services to one
  // secret) may share a stretch and a label: a label there names both. Any other line keeps apart.
  const sameMeaning = (a: VisualLink, b: VisualLink) => a.label === b.label && (a.to === b.to || a.from === b.from);
  // Every line is routed first, so a label can keep clear of all of them, not only of the lines
  // drawn before it (several services that use the same secret otherwise draw lines over labels).
  const routed: Array<{ link: VisualLink; points: Point[] }> = [];
  for (const link of labelsFirst) {
    const from = drawing.positions.get(link.from);
    const to = drawing.positions.get(link.to);
    if (!from || !to) continue;
    const obstacles = rects.filter(rect => rect !== from && rect !== to
      && (!denselyPlaced || (rect.x < Math.max(from.x + from.w, to.x + to.w) + 32
        && rect.x + rect.w > Math.min(from.x, to.x) - 32
        && rect.y < Math.max(from.y + from.h, to.y + to.h) + 32 && rect.y + rect.h > Math.min(from.y, to.y) - 32)));
    // The stretches of lines already drawn that this one must not run along.
    const others = denselyPlaced ? [] : routed.filter(other => !sameMeaning(other.link, link))
      .flatMap(other => other.points.slice(1).map((point, i) => [other.points[i], point] as const));
    const dx = to.x + to.w / 2 - from.x - from.w / 2;
    const dy = to.y + to.h / 2 - from.y - from.h / 2;
    const allSides = Object.keys(offsets) as Port[];
    const fromSides = denselyPlaced ? [dy < 0 ? 'top' : 'bottom', dx < 0 ? 'left' : 'right'] as const : allSides;
    const toSides = denselyPlaced ? [dy < 0 ? 'bottom' : 'top', dx < 0 ? 'right' : 'left'] as const : allSides;
    let best: { score: number; points: Point[]; fromKey: string; toKey: string; startUse: number; endUse: number } | undefined;
    // Each end may also move one place along its side, so two lines that meet between two
    // neighbouring resources can pass each other instead of joining into one.
    const shifts = denselyPlaced ? [0] : [0, 1];
    for (const start of fromSides) for (const end of toSides) for (const startShift of shifts) for (const endShift of shifts) {
      const fromKey = JSON.stringify([link.from, start]);
      const toKey = JSON.stringify([link.to, end]);
      const startUse = (usedPorts.get(fromKey) ?? 0) + startShift;
      const endUse = (usedPorts.get(toKey) ?? 0) + endShift;
      const offset = (count: number) => count ? Math.min(18, Math.ceil(count / 2) * 8) * (count % 2 ? 1 : -1) : 0;
      const startPoint = connectionPort(from, drawing.compact, start, 2, offset(startUse));
      const endPoint = connectionPort(to, drawing.compact, end, 3, offset(endUse));
      const a = connectionPort(from, drawing.compact, start,
        start === 'left' || start === 'right' ? Math.max(14, (from.w - (drawing.compact ? 43 : 57)) / 2 + 9) : 14, offset(startUse));
      const b = connectionPort(to, drawing.compact, end,
        end === 'left' || end === 'right' ? Math.max(17, (to.w - (drawing.compact ? 43 : 57)) / 2 + 9) : 17, offset(endUse));
      const midX = (a.x + b.x) / 2;
      const midY = (a.y + b.y) / 2;
      const lanes = [
        [{ x: midX, y: a.y }, { x: midX, y: b.y }],
        [{ x: a.x, y: midY }, { x: b.x, y: midY }],
        [{ x: a.x, y: b.y }], [{ x: b.x, y: a.y }],
        ...[Math.min(a.x, b.x) - 22, Math.max(a.x, b.x) + 22, drawing.project.x - 7,
          drawing.project.x + drawing.project.w + 7].map(x => [{ x, y: a.y }, { x, y: b.y }]),
        ...[Math.min(a.y, b.y) - 24, Math.max(a.y, b.y) + 24].map(y => [{ x: a.x, y }, { x: b.x, y }]),
      ];
      for (const lane of denselyPlaced ? lanes.slice(0, 4) : lanes) {
        const points = [startPoint, a, ...lane, b, endPoint].filter((point, i, all) =>
          !i || point.x !== all[i - 1].x || point.y !== all[i - 1].y);
        if (points.some(point => point.x < 3 || point.x > drawing.width - 3 || point.y < 3 || point.y > drawing.height - 3)) continue;
        let score = lane.length * 6 + (startUse + endUse) * 9;
        const straight = simplify(points);
        for (let i = 1; i < straight.length; i++) {
          if (others.some(([p, q]) => runsAlong(straight[i - 1], straight[i], p, q))) score += 2500;
        }
        for (let i = 1; i < points.length; i++) {
          const [previous, current] = [points[i - 1], points[i]];
          score += segmentLength(previous, current);
          if (obstacles.some(rect => intersects(previous, current, rect))) score += 3000;
          if (i > 1 && intersects(previous, current, from)) score += 3000;
          if (i < points.length - 1 && intersects(previous, current, to)) score += 3000;
          if (i > 1) {
            const older = points[i - 2];
            const turn = (previous.x - older.x) * (current.x - previous.x) + (previous.y - older.y) * (current.y - previous.y);
            if (turn < 0) score += 1000;
          }
        }
        if (!best || score < best.score) best = { score, points, fromKey, toKey, startUse, endUse };
      }
    }
    if (!best) continue;
    usedPorts.set(best.fromKey, best.startUse + 1);
    usedPorts.set(best.toKey, best.endUse + 1);
    routed.push({ link, points: simplify(best.points) });
  }
  // The ink of each line, as thin boxes a label must not cover (its own line excepted: a label sits on it).
  const lineBoxes = routed.map(({ points }) => points.slice(1).map((point, i) => ({
    x: Math.min(point.x, points[i].x) - 1, y: Math.min(point.y, points[i].y) - 1,
    w: Math.abs(point.x - points[i].x) + 2, h: Math.abs(point.y - points[i].y) + 2,
  })));
  const overlaps = (box: MapRect, rect: MapRect) =>
    box.x < rect.x + rect.w && box.x + box.w > rect.x && box.y < rect.y + rect.h && box.y + box.h > rect.y;
  const kinds = [...new Set(routed.map(({ link }) => link.label))];
  const named = (placed: Map<number, Label>) => new Set([...placed].filter(([, label]) => label.labelPoint)
    .map(([index]) => routed[index].link.label));
  // One label of each kind first ("Uses database" once before a second "Public endpoint"), so a
  // crowded drawing still names every kind of connection. A kind left without a label goes first
  // in the next try; the try that names the most kinds is kept.
  let priority = kinds;
  let best = placeLabels(priority);
  for (let round = 0; round < kinds.length && named(best).size < kinds.length; round++) {
    const current = named(best);
    priority = [...kinds.filter(kind => !current.has(kind)), ...priority.filter(kind => current.has(kind))];
    const next = placeLabels(priority);
    if (named(next).size > current.size) best = next;
  }
  return routed.map(({ link, points }, index) => ({ ...link, path: roundedPath(points), ...best.get(index)! }));

  function placeLabels(order: string[]) {
    const labelRects: MapRect[] = [];
    const placed = new Map<number, Label>();
    for (const kind of order) {
      for (const [index, { link }] of routed.entries()) {
        if (link.label !== kind) continue;
        const label = labelFor(index, labelRects);
        placed.set(index, label);
        if (label.labelPoint) break;
      }
    }
    for (const index of routed.keys()) if (!placed.has(index)) placed.set(index, labelFor(index, labelRects));
    return placed;
  }

  function labelFor(index: number, labelRects: MapRect[]): Label {
    const { link, points } = routed[index];
    const textWidth = Math.min(146, Math.max(48, link.label.length * 6.25 + 14));
    const otherLines = lineBoxes.flatMap((boxes, other) => other === index || sameMeaning(routed[other].link, link) ? [] : boxes);
    const segments = points.slice(1).map((point, i) => ({ from: points[i], to: point,
      length: segmentLength(point, points[i]), horizontal: point.y === points[i].y }))
      .filter(segment => segment.length > 13)
      .sort((a, b) => (b.length + Number(b.horizontal) * 18) - (a.length + Number(a.horizontal) * 18));
    // Along each segment: the middle first, then further towards either end.
    const candidates = segments.flatMap(segment => [0.5, 0.35, 0.65, 0.2, 0.8].flatMap(share => {
      const point = { x: segment.from.x + (segment.to.x - segment.from.x) * share, y: segment.from.y + (segment.to.y - segment.from.y) * share };
      return [point, { x: point.x + (segment.horizontal ? 16 : 0), y: point.y - (segment.horizontal ? 0 : 12) },
        { x: point.x - (segment.horizontal ? 16 : 0), y: point.y + (segment.horizontal ? 0 : 12) }];
    }));
    const label = candidates.find(point => {
      const box = { x: point.x - textWidth / 2, y: point.y - 10, w: textWidth, h: 20 };
      return box.x >= 3 && box.x + box.w <= drawing.width - 3
        && ![...labelObstacles, ...labelRects, ...otherLines].some(rect => overlaps(box, rect));
    });
    // No free place: the line is drawn without its label (its hover title still names it).
    if (label) labelRects.push({ x: label.x - textWidth / 2, y: label.y - 10, w: textWidth, h: 20 });
    return { labelPoint: label, textWidth };
  }
}

