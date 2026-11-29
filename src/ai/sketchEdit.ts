/* Non-interactive sketch editing for the autonomous CAD agent.
 *
 * The app's sketch tools are pointer-driven; an agent needs the same operations
 * expressed as data. Everything here mutates a `Sketch` in place and reports
 * what it changed, so `main.ts` can wrap the whole call in one undo entry and
 * feed the result back to the model as an observation. */
import type { ArcEntity, CircleEntity, LineEntity, Sketch, SketchConstraint, SketchEntity, SketchPoint, Vec2 } from "../model/types";

export interface SketchEditResult {
  changed: boolean;
  notes: string[];
  errors: string[];
}

export interface EntityInput {
  id?: string;
  kind?: string;
  construction?: boolean;
  p1?: unknown;
  p2?: unknown;
  center?: unknown;
  radius?: unknown;
  start?: unknown;
  end?: unknown;
  ccw?: unknown;
  points?: unknown[];
}

export interface ConstraintInput {
  type?: string;
  entity?: string;
  a?: string;
  b?: string;
  value?: unknown;
  expression?: string;
}

export interface CircleUpdate {
  id?: string;
  which?: number;
  from?: unknown;
  to?: unknown;
  x?: number;
  y?: number;
  radius?: number;
}

export interface PointMove {
  id?: string;
  index?: number;
  from?: unknown;
  to?: unknown;
  x?: number;
  y?: number;
  dx?: number;
  dy?: number;
}

export interface DimensionUpdate {
  id?: string;
  entity?: string;
  type?: string;
  value?: unknown;
  expression?: string;
}

const isNum = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Read a point from an `[x, y]` array, `{x, y}` object or a sketch-point id. */
export function readPoint(value: unknown, sketch?: Sketch): Vec2 | null {
  if (Array.isArray(value) && value.length >= 2 && isNum(value[0]) && isNum(value[1])) return { x: value[0], y: value[1] };
  if (value && typeof value === "object") {
    const obj = value as { x?: unknown; y?: unknown; id?: unknown };
    if (isNum(obj.x) && isNum(obj.y)) return { x: obj.x, y: obj.y };
    if (typeof obj.id === "string" && sketch) {
      const point = sketch.points.find((p) => p.id === obj.id);
      if (point) return { x: point.x, y: point.y };
    }
  }
  if (typeof value === "string" && sketch) {
    const point = sketch.points.find((p) => p.id === value);
    if (point) return { x: point.x, y: point.y };
  }
  return null;
}

let counter = 0;
function newId(prefix: string, sketch: Sketch): string {
  let id = "";
  do {
    counter += 1;
    id = `${prefix}_${Date.now().toString(36)}${counter.toString(36)}`;
  } while (sketch.points.some((p) => p.id === id) || sketch.entities.some((e) => e.id === id) || sketch.constraints.some((c) => c.id === id));
  return id;
}

/** Reuse an existing coincident point instead of stacking duplicates. */
function pointAt(sketch: Sketch, target: Vec2): SketchPoint {
  const existing = sketch.points.find((p) => Math.abs(p.x - target.x) < 1e-6 && Math.abs(p.y - target.y) < 1e-6);
  if (existing) return existing;
  const point: SketchPoint = { id: newId("pt", sketch), x: target.x, y: target.y };
  sketch.points.push(point);
  return point;
}

/** Remove points no entity or constraint references. */
function prunePoints(sketch: Sketch): void {
  const used = new Set<string>();
  for (const entity of sketch.entities) {
    if (entity.kind === "line") {
      used.add(entity.p1);
      used.add(entity.p2);
    } else if (entity.kind === "circle") {
      used.add(entity.center);
    } else if (entity.kind === "arc") {
      used.add(entity.center);
      used.add(entity.start);
      used.add(entity.end);
    } else if (entity.kind === "spline") {
      for (const id of entity.points) used.add(id);
    }
  }
  for (const constraint of sketch.constraints) {
    if (constraint.a) used.add(constraint.a);
    if (constraint.b) used.add(constraint.b);
  }
  sketch.points = sketch.points.filter((p) => used.has(p.id));
}

function circles(sketch: Sketch): CircleEntity[] {
  return sketch.entities.filter((e): e is CircleEntity => e.kind === "circle");
}

function lines(sketch: Sketch): LineEntity[] {
  return sketch.entities.filter((e): e is LineEntity => e.kind === "line");
}

function pointById(sketch: Sketch, id: string): SketchPoint | undefined {
  return sketch.points.find((p) => p.id === id);
}

/** Nearest point in the sketch to a target, excluding already claimed points. */
function nearestPoint(sketch: Sketch, target: Vec2, claimed: Set<string>): SketchPoint | undefined {
  let best: SketchPoint | undefined;
  let bestDistance = Infinity;
  for (const point of sketch.points) {
    if (claimed.has(point.id)) continue;
    const distance = Math.hypot(point.x - target.x, point.y - target.y);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = point;
    }
  }
  return best;
}

/** Full sketch editing entry point used by the `edit-sketch` command. */
export function applySketchEdits(sketch: Sketch, params: Record<string, unknown>): SketchEditResult {
  const notes: string[] = [];
  const errors: string[] = [];
  let changed = false;

  // --- move points ---------------------------------------------------------
  if (Array.isArray(params.movePoints)) {
    const claimed = new Set<string>();
    for (const raw of params.movePoints) {
      if (!raw || typeof raw !== "object") continue;
      const move = raw as PointMove;
      let point = move.id ? pointById(sketch, move.id) : undefined;
      if (!point && typeof move.index === "number" && sketch.points[move.index]) point = sketch.points[move.index];
      if (!point) {
        const target = readPoint(move.from, sketch) ?? readPoint({ x: move.x, y: move.y });
        if (target) point = nearestPoint(sketch, target, claimed);
      }
      if (!point) {
        errors.push(`movePoints: no point for ${JSON.stringify(move)}`);
        continue;
      }
      claimed.add(point.id);
      const destination = readPoint(move.to, sketch);
      if (destination) {
        point.x = destination.x;
        point.y = destination.y;
      } else {
        if (isNum(move.x)) point.x = move.x;
        else if (isNum(move.dx)) point.x += move.dx;
        if (isNum(move.y)) point.y = move.y;
        else if (isNum(move.dy)) point.y += move.dy;
      }
      changed = true;
      notes.push(`moved ${point.id} to (${point.x.toFixed(2)}, ${point.y.toFixed(2)})`);
    }
  }

  // --- circles (hole centres and radii) ------------------------------------
  if (Array.isArray(params.updateCircles)) {
    const all = circles(sketch);
    const claimed = new Set<string>();
    for (const raw of params.updateCircles) {
      if (!raw || typeof raw !== "object") continue;
      const update = raw as CircleUpdate;
      let circle = update.id ? all.find((c) => c.id === update.id) : undefined;
      if (!circle && typeof update.which === "number" && all[update.which] && !claimed.has(all[update.which].id)) {
        circle = all[update.which];
      }
      const target = readPoint(update.to, sketch) ?? readPoint(update.from, sketch) ?? readPoint({ x: update.x, y: update.y });
      if (!circle && target) {
        let best: CircleEntity | undefined;
        let bestDistance = Infinity;
        for (const candidate of all) {
          if (claimed.has(candidate.id)) continue;
          const center = pointById(sketch, candidate.center);
          if (!center) continue;
          const distance = Math.hypot(center.x - target.x, center.y - target.y);
          if (distance < bestDistance) {
            bestDistance = distance;
            best = candidate;
          }
        }
        circle = best;
      }
      if (!circle) {
        errors.push(`updateCircles: no circle for ${JSON.stringify(update)}`);
        continue;
      }
      claimed.add(circle.id);
      const center = pointById(sketch, circle.center);
      if (center) {
        if (isNum(update.x)) center.x = update.x;
        if (isNum(update.y)) center.y = update.y;
        const destination = readPoint(update.to, sketch);
        if (destination) {
          center.x = destination.x;
          center.y = destination.y;
        }
      }
      if (isNum(update.radius) && update.radius > 0) circle.radius = update.radius;
      changed = true;
      const now = center ? `(${center.x.toFixed(2)}, ${center.y.toFixed(2)})` : "?";
      notes.push(`circle ${circle.id} centre ${now} r=${circle.radius}`);
    }
  }

  // --- add geometry --------------------------------------------------------
  if (Array.isArray(params.addEntities)) {
    for (const raw of params.addEntities) {
      if (!raw || typeof raw !== "object") continue;
      const input = raw as EntityInput;
      const kind = String(input.kind ?? "line").toLowerCase();
      const construction = input.construction === true;
      if (kind === "line") {
        const a = readPoint(input.p1);
        const b = readPoint(input.p2);
        if (!a || !b) {
          errors.push("addEntities: line needs p1 and p2");
          continue;
        }
        const p1 = pointAt(sketch, a);
        const p2 = pointAt(sketch, b);
        sketch.entities.push({ id: input.id ?? newId("ln", sketch), kind: "line", p1: p1.id, p2: p2.id, construction });
        changed = true;
        notes.push(`added line ${p1.id}..${p2.id}`);
      } else if (kind === "circle") {
        const center = readPoint(input.center);
        const radius = Number(input.radius);
        if (!center || !Number.isFinite(radius) || radius <= 0) {
          errors.push("addEntities: circle needs center and radius");
          continue;
        }
        const c = pointAt(sketch, center);
        sketch.entities.push({ id: input.id ?? newId("ci", sketch), kind: "circle", center: c.id, radius, construction });
        changed = true;
        notes.push(`added circle at (${center.x}, ${center.y}) r=${radius}`);
      } else if (kind === "arc") {
        const center = readPoint(input.center);
        const start = readPoint(input.start);
        const end = readPoint(input.end);
        const radius = Number(input.radius);
        if (!center || !start || !end || !Number.isFinite(radius) || radius <= 0) {
          errors.push("addEntities: arc needs center, start, end and radius");
          continue;
        }
        const c = pointAt(sketch, center);
        const s = pointAt(sketch, start);
        const e = pointAt(sketch, end);
        sketch.entities.push({
          id: input.id ?? newId("ar", sketch),
          kind: "arc",
          center: c.id,
          start: s.id,
          end: e.id,
          radius,
          ccw: input.ccw !== false,
          construction,
        });
        changed = true;
        notes.push(`added arc at (${center.x}, ${center.y}) r=${radius}`);
      } else if (kind === "spline") {
        const points = (input.points ?? []).map((p) => readPoint(p)).filter((p): p is Vec2 => !!p);
        if (points.length < 2) {
          errors.push("addEntities: spline needs at least two points");
          continue;
        }
        const created = points.map((p) => pointAt(sketch, p));
        sketch.entities.push({ id: input.id ?? newId("sp", sketch), kind: "spline", points: created.map((p) => p.id), construction });
        changed = true;
        notes.push(`added spline with ${created.length} points`);
      } else {
        errors.push(`addEntities: unsupported kind "${kind}"`);
      }
    }
  }

  // --- add constraints -----------------------------------------------------
  if (Array.isArray(params.addConstraints)) {
    for (const raw of params.addConstraints) {
      if (!raw || typeof raw !== "object") continue;
      const input = raw as ConstraintInput;
      const type = String(input.type ?? "").toLowerCase();
      const allowed = ["horizontal", "vertical", "coincident", "distance", "radius", "tangent", "fix", "equal", "perpendicular", "angle"];
      if (!allowed.includes(type)) {
        errors.push(`addConstraints: unsupported type "${type}"`);
        continue;
      }
      const constraint: SketchConstraint = {
        id: newId("c", sketch),
        type: type as SketchConstraint["type"],
        entity: input.entity,
        a: input.a,
        b: input.b,
        value: isNum(Number(input.value)) ? Number(input.value) : undefined,
        expression: input.expression,
      };
      sketch.constraints.push(constraint);
      changed = true;
      notes.push(`added ${type} constraint`);
    }
  }

  // --- delete geometry -----------------------------------------------------
  if (Array.isArray(params.deleteEntities)) {
    const ids = new Set(params.deleteEntities.map(String));
    const before = sketch.entities.length;
    sketch.entities = sketch.entities.filter((e) => !ids.has(e.id));
    sketch.constraints = sketch.constraints.filter((c) => !c.entity || !ids.has(c.entity));
    if (sketch.entities.length !== before) {
      changed = true;
      notes.push(`deleted ${before - sketch.entities.length} entity(ies)`);
    }
  }

  // --- construction flag ---------------------------------------------------
  if (Array.isArray(params.forConstruction)) {
    for (const raw of params.forConstruction) {
      if (!raw || typeof raw !== "object") continue;
      const entry = raw as { id?: string; ids?: string[]; construction?: boolean; value?: boolean };
      const ids = entry.ids ?? (entry.id ? [entry.id] : []);
      const value = entry.construction ?? entry.value ?? true;
      for (const id of ids) {
        const entity = sketch.entities.find((e) => e.id === id);
        if (entity) {
          entity.construction = value;
          changed = true;
          notes.push(`${value ? "construction" : "normal"} ${id}`);
        }
      }
    }
  }

  // --- dimensions ----------------------------------------------------------
  if (Array.isArray(params.setDimensions)) {
    for (const raw of params.setDimensions) {
      if (!raw || typeof raw !== "object") continue;
      const update = raw as DimensionUpdate;
      let constraint = update.id ? sketch.constraints.find((c) => c.id === update.id) : undefined;
      if (!constraint && update.entity) {
        constraint = sketch.constraints.find((c) => c.entity === update.entity && (!update.type || c.type === update.type));
      }
      if (!constraint && update.type) constraint = sketch.constraints.find((c) => c.type === update.type);
      if (!constraint) {
        errors.push(`setDimensions: no constraint for ${JSON.stringify(update)}`);
        continue;
      }
      const value = Number(update.value);
      if (Number.isFinite(value)) constraint.value = value;
      if (update.expression !== undefined) constraint.expression = update.expression;
      changed = true;
      notes.push(`dimension ${constraint.id} = ${constraint.expression ?? constraint.value}`);
    }
  }

  if (params.sketchFillet || params["sketch-fillet"]) {
    const spec = (params.sketchFillet ?? params["sketch-fillet"]) as { radius?: unknown; at?: unknown };
    const radius = Number(spec?.radius ?? 2);
    const result = cornerRound(sketch, "fillet", radius, spec?.at);
    if (result.changed) changed = true;
    notes.push(...result.notes);
    errors.push(...result.errors);
  }

  if (params.sketchChamfer || params["sketch-chamfer"]) {
    const spec = (params.sketchChamfer ?? params["sketch-chamfer"]) as { distance?: unknown; at?: unknown };
    const distance = Number(spec?.distance ?? 1);
    const result = cornerRound(sketch, "chamfer", distance, spec?.at);
    if (result.changed) changed = true;
    notes.push(...result.notes);
    errors.push(...result.errors);
  }

  if (params.sketchPattern || params["sketch-pattern"]) {
    const spec = (params.sketchPattern ?? params["sketch-pattern"]) as { count?: unknown; spacing?: unknown; axis?: unknown; angle?: unknown };
    const result = patternSketch(sketch, spec);
    if (result.changed) changed = true;
    notes.push(...result.notes);
    errors.push(...result.errors);
  }

  if (params.offset) {
    const spec = params.offset as { distance?: unknown; entities?: unknown };
    const result = offsetSketch(sketch, Number(spec.distance ?? 2), Array.isArray(spec.entities) ? spec.entities.map(String) : undefined);
    if (result.changed) changed = true;
    notes.push(...result.notes);
    errors.push(...result.errors);
  }

  if (params.trim) {
    // A non-interactive trim: remove the entities the model names.
    const spec = params.trim as { entities?: unknown };
    const ids = Array.isArray(spec.entities) ? spec.entities.map(String) : [];
    if (ids.length) {
      sketch.entities = sketch.entities.filter((e) => !ids.includes(e.id));
      changed = true;
      notes.push(`trimmed ${ids.length} entity(ies)`);
    }
  }

  if (changed) prunePoints(sketch);
  return { changed, notes, errors };
}

/** Fillet or chamfer every corner where exactly two straight lines meet. */
function cornerRound(sketch: Sketch, mode: "fillet" | "chamfer", size: number, at: unknown): SketchEditResult {
  const notes: string[] = [];
  const errors: string[] = [];
  let changed = false;
  if (!(size > 0)) return { changed, notes, errors: ["size must be positive"] };
  const requested = Array.isArray(at) ? new Set(at.map(String)) : null;
  const corners = new Set<string>();
  for (const line of lines(sketch)) {
    corners.add(line.p1);
    corners.add(line.p2);
  }
  for (const cornerId of corners) {
    if (requested && !requested.has(cornerId)) continue;
    const corner = pointById(sketch, cornerId);
    if (!corner) continue;
    const touching = lines(sketch).filter((l) => l.p1 === cornerId || l.p2 === cornerId);
    if (touching.length !== 2) continue;
    const other = (line: LineEntity): SketchPoint | undefined => pointById(sketch, line.p1 === cornerId ? line.p2 : line.p1);
    const a = other(touching[0]);
    const b = other(touching[1]);
    if (!a || !b) continue;
    const lenA = Math.hypot(a.x - corner.x, a.y - corner.y);
    const lenB = Math.hypot(b.x - corner.x, b.y - corner.y);
    if (lenA < 1e-6 || lenB < 1e-6) continue;
    const u1 = { x: (a.x - corner.x) / lenA, y: (a.y - corner.y) / lenA };
    const u2 = { x: (b.x - corner.x) / lenB, y: (b.y - corner.y) / lenB };
    const dot = Math.max(-1, Math.min(1, u1.x * u2.x + u1.y * u2.y));
    const angle = Math.acos(dot);
    if (angle < 1e-3 || Math.PI - angle < 1e-3) continue;
    const maxSize = Math.min(lenA, lenB) * 0.49;
    if (mode === "chamfer") {
      const d = Math.min(size, maxSize);
      if (!(d > 0)) continue;
      const t1 = pointAt(sketch, { x: corner.x + u1.x * d, y: corner.y + u1.y * d });
      const t2 = pointAt(sketch, { x: corner.x + u2.x * d, y: corner.y + u2.y * d });
      if (touching[0].p1 === cornerId) touching[0].p1 = t1.id;
      else touching[0].p2 = t1.id;
      if (touching[1].p1 === cornerId) touching[1].p1 = t2.id;
      else touching[1].p2 = t2.id;
      sketch.entities.push({ id: newId("ln", sketch), kind: "line", p1: t1.id, p2: t2.id });
      changed = true;
      notes.push(`chamfer ${d.toFixed(2)} mm at ${cornerId}`);
      continue;
    }
    const t = Math.min(size / Math.tan(angle / 2), maxSize);
    if (!(t > 0)) continue;
    const t1 = pointAt(sketch, { x: corner.x + u1.x * t, y: corner.y + u1.y * t });
    const t2 = pointAt(sketch, { x: corner.x + u2.x * t, y: corner.y + u2.y * t });
    const radius = t * Math.tan(angle / 2);
    // Arc centre on the angle bisector, distance r / sin(theta/2).
    const bis = { x: u1.x + u2.x, y: u1.y + u2.y };
    const bisLen = Math.hypot(bis.x, bis.y) || 1;
    const distance = radius / Math.sin(angle / 2);
    const centre = pointAt(sketch, { x: corner.x + (bis.x / bisLen) * distance, y: corner.y + (bis.y / bisLen) * distance });
    // Trim the two lines back to the tangent points.
    if (touching[0].p1 === cornerId) touching[0].p1 = t1.id;
    else touching[0].p2 = t1.id;
    if (touching[1].p1 === cornerId) touching[1].p1 = t2.id;
    else touching[1].p2 = t2.id;
    const cross = u1.x * u2.y - u1.y * u2.x;
    sketch.entities.push({
      id: newId("ar", sketch),
      kind: "arc",
      center: centre.id,
      start: t1.id,
      end: t2.id,
      radius,
      ccw: cross > 0,
    });
    changed = true;
    notes.push(`fillet r=${radius.toFixed(2)} mm at ${cornerId}`);
  }
  if (!changed) errors.push("no corner with exactly two straight edges was found");
  return { changed, notes, errors };
}

/** Linear or circular copy of every sketch entity. */
function patternSketch(sketch: Sketch, spec: { count?: unknown; spacing?: unknown; axis?: unknown; angle?: unknown }): SketchEditResult {
  const notes: string[] = [];
  const errors: string[] = [];
  const count = Math.max(2, Math.min(40, Math.round(Number(spec.count ?? 2))));
  const angle = Number(spec.angle);
  const circular = Number.isFinite(angle) && angle !== 0;
  const spacing = Number(spec.spacing ?? 10);
  const axis = String(spec.axis ?? "x") === "y" ? "y" : "x";
  const source = sketch.entities.filter((e) => !e.construction);
  if (!source.length) return { changed: false, notes, errors: ["the sketch has no geometry to pattern"] };
  for (let copy = 1; copy < count; copy++) {
    const offsetX = circular ? 0 : axis === "x" ? spacing * copy : 0;
    const offsetY = circular ? 0 : axis === "y" ? spacing * copy : 0;
    const rotation = circular ? (angle * Math.PI * copy) / 180 : 0;
    const transform = (target: Vec2): Vec2 => {
      if (!circular) return { x: target.x + offsetX, y: target.y + offsetY };
      return { x: target.x * Math.cos(rotation) - target.y * Math.sin(rotation), y: target.x * Math.sin(rotation) + target.y * Math.cos(rotation) };
    };
    for (const entity of source) {
      if (entity.kind === "line") {
        const p1 = pointById(sketch, entity.p1);
        const p2 = pointById(sketch, entity.p2);
        if (!p1 || !p2) continue;
        const a = pointAt(sketch, transform(p1));
        const b = pointAt(sketch, transform(p2));
        sketch.entities.push({ id: newId("ln", sketch), kind: "line", p1: a.id, p2: b.id, construction: entity.construction });
      } else if (entity.kind === "circle") {
        const center = pointById(sketch, entity.center);
        if (!center) continue;
        const c = pointAt(sketch, transform(center));
        sketch.entities.push({ id: newId("ci", sketch), kind: "circle", center: c.id, radius: entity.radius, construction: entity.construction });
      } else if (entity.kind === "arc") {
        const center = pointById(sketch, entity.center);
        const start = pointById(sketch, entity.start);
        const end = pointById(sketch, entity.end);
        if (!center || !start || !end) continue;
        const c = pointAt(sketch, transform(center));
        const s = pointAt(sketch, transform(start));
        const e = pointAt(sketch, transform(end));
        sketch.entities.push({ id: newId("ar", sketch), kind: "arc", center: c.id, start: s.id, end: e.id, radius: entity.radius, ccw: entity.ccw, construction: entity.construction });
      } else if (entity.kind === "spline") {
        const points = entity.points.map((id) => pointById(sketch, id)).filter((p): p is SketchPoint => !!p);
        if (points.length < 2) continue;
        const created = points.map((p) => pointAt(sketch, transform(p)));
        sketch.entities.push({ id: newId("sp", sketch), kind: "spline", points: created.map((p) => p.id), construction: entity.construction });
      }
    }
  }
  notes.push(`patterned ${source.length} entity(ies) × ${count}`);
  return { changed: true, notes, errors };
}

/** Offset circles outwards and closed line loops along their vertex bisectors. */
function offsetSketch(sketch: Sketch, distance: number, only?: string[]): SketchEditResult {
  const notes: string[] = [];
  const errors: string[] = [];
  if (!Number.isFinite(distance) || distance === 0) return { changed: false, notes, errors: ["offset distance must be non-zero"] };
  let changed = false;
  for (const circle of circles(sketch)) {
    if (only && !only.includes(circle.id)) continue;
    const radius = circle.radius + distance;
    if (radius <= 0.01) continue;
    circle.radius = radius;
    changed = true;
    notes.push(`offset circle ${circle.id} to r=${radius.toFixed(2)}`);
  }
  // Closed loops of straight lines: offset each vertex along the angle bisector.
  const used = new Set<string>();
  const lineList = lines(sketch);
  for (const startLine of lineList) {
    if (only && !only.includes(startLine.id)) continue;
    if (used.has(startLine.id)) continue;
    const loop: LineEntity[] = [];
    let current: LineEntity | undefined = startLine;
    const startPoint = startLine.p1;
    let guard = 0;
    while (current && guard++ < 200) {
      loop.push(current);
      used.add(current.id);
      const nextId: string = current.p2;
      if (nextId === startPoint) break;
      const next: LineEntity | undefined = lineList.find(
        (l) => !used.has(l.id) && (l.p1 === nextId || l.p2 === nextId),
      );
      if (!next) {
        loop.length = 0;
        break;
      }
      current = next;
    }
    if (loop.length < 3) continue;
    const ordered: SketchPoint[] = [];
    for (const line of loop) {
      const point = pointById(sketch, line.p1);
      if (point) ordered.push(point);
    }
    if (ordered.length !== loop.length) continue;
    const area = ordered.reduce((sum, point, index) => {
      const next = ordered[(index + 1) % ordered.length];
      return sum + (point.x * next.y - next.x * point.y);
    }, 0);
    const sign = area >= 0 ? 1 : -1;
    const targets = ordered.map((point, index) => {
      const prev = ordered[(index - 1 + ordered.length) % ordered.length];
      const next = ordered[(index + 1) % ordered.length];
      const e1 = { x: point.x - prev.x, y: point.y - prev.y };
      const e2 = { x: next.x - point.x, y: next.y - point.y };
      const len1 = Math.hypot(e1.x, e1.y) || 1;
      const len2 = Math.hypot(e2.x, e2.y) || 1;
      const n1 = { x: (sign * e1.y) / len1, y: (-sign * e1.x) / len1 };
      const n2 = { x: (sign * e2.y) / len2, y: (-sign * e2.x) / len2 };
      const bis = { x: n1.x + n2.x, y: n1.y + n2.y };
      const bisLen = Math.hypot(bis.x, bis.y) || 1;
      const cos = Math.max(0.2, (n1.x * bis.x + n1.y * bis.y) / bisLen);
      return { x: point.x + (bis.x / bisLen) * (distance / cos), y: point.y + (bis.y / bisLen) * (distance / cos) };
    });
    ordered.forEach((point, index) => {
      point.x = targets[index].x;
      point.y = targets[index].y;
    });
    changed = true;
    notes.push(`offset ${loop.length}-edge loop by ${distance} mm`);
  }
  if (!changed) errors.push("no circle or closed line loop matched the offset request");
  return { changed, notes, errors };
}

/** Compact, model-facing summary of one sketch. */
export function sketchSummary(sketch: Sketch, closed: boolean, area: number) {
  return {
    id: sketch.id,
    name: sketch.name,
    plane: { kind: sketch.plane.kind, name: sketch.plane.name, origin: sketch.plane.origin, u: sketch.plane.u, v: sketch.plane.v, n: sketch.plane.n },
    closed,
    area: Math.round(area * 1000) / 1000,
    points: sketch.points.map((p) => ({ id: p.id, x: Math.round(p.x * 1000) / 1000, y: Math.round(p.y * 1000) / 1000 })),
    entities: sketch.entities.map((entity: SketchEntity) => {
      const base: Record<string, unknown> = { id: entity.id, kind: entity.kind };
      if (entity.construction) base.construction = true;
      if (entity.kind === "line") {
        base.p1 = entity.p1;
        base.p2 = entity.p2;
      } else if (entity.kind === "circle") {
        base.center = entity.center;
        base.radius = entity.radius;
      } else if (entity.kind === "arc") {
        base.center = entity.center;
        base.start = entity.start;
        base.end = entity.end;
        base.radius = entity.radius;
        base.ccw = (entity as ArcEntity).ccw;
      } else if (entity.kind === "spline") {
        base.points = entity.points;
      }
      return base;
    }),
    constraints: sketch.constraints.map((c) => ({ id: c.id, type: c.type, entity: c.entity, a: c.a, b: c.b, value: c.value, expression: c.expression })),
  };
}
