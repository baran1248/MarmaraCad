import { describe, expect, it } from "vitest";
import { applySketchEdits, readPoint, sketchSummary } from "../src/ai/sketchEdit";
import type { Sketch, SketchEntity, SketchPoint } from "../src/model/types";

function sketchWithCircles(): Sketch {
  const points: SketchPoint[] = [
    { id: "p1", x: -48, y: -30 },
    { id: "p2", x: 48, y: -30 },
    { id: "p3", x: 48, y: 30 },
    { id: "p4", x: -48, y: 30 },
  ];
  const entities: SketchEntity[] = points.map((point, index) => ({ id: `c${index + 1}`, kind: "circle", center: point.id, radius: 4.5 }));
  return {
    id: "sk1",
    name: "Sketch1",
    plane: { kind: "top", name: "Top Plane", origin: [0, 0, 0], u: [1, 0, 0], v: [0, 0, -1], n: [0, 1, 0] },
    points,
    entities,
    constraints: [{ id: "dim1", type: "radius", entity: "c1", value: 4.5 }],
    visible: false,
  };
}

function rectangle(): Sketch {
  const points: SketchPoint[] = [
    { id: "a", x: 0, y: 0 },
    { id: "b", x: 100, y: 0 },
    { id: "c", x: 100, y: 60 },
    { id: "d", x: 0, y: 60 },
  ];
  return {
    id: "sk2",
    name: "Sketch2",
    plane: { kind: "top", name: "Top Plane", origin: [0, 0, 0], u: [1, 0, 0], v: [0, 0, -1], n: [0, 1, 0] },
    points,
    entities: [
      { id: "l1", kind: "line", p1: "a", p2: "b" },
      { id: "l2", kind: "line", p1: "b", p2: "c" },
      { id: "l3", kind: "line", p1: "c", p2: "d" },
      { id: "l4", kind: "line", p1: "d", p2: "a" },
    ],
    constraints: [],
    visible: false,
  };
}

describe("sketch editing engine", () => {
  it("moves the four corner holes to their nearest targets", () => {
    const sketch = sketchWithCircles();
    const result = applySketchEdits(sketch, {
      updateCircles: [{ x: -50, y: -30 }, { x: 50, y: -30 }, { x: 50, y: 30 }, { x: -50, y: 30 }],
    });
    expect(result.changed).toBe(true);
    expect(result.errors).toEqual([]);
    const centers = sketch.entities
      .filter((e) => e.kind === "circle")
      .map((circle) => sketch.points.find((p) => p.id === (circle as { center: string }).center))
      .map((point) => [point?.x, point?.y]);
    expect(centers).toEqual([
      [-50, -30],
      [50, -30],
      [50, 30],
      [-50, 30],
    ]);
  });

  it("updates a circle radius by index and a dimension by entity", () => {
    const sketch = sketchWithCircles();
    applySketchEdits(sketch, {
      updateCircles: [{ which: 0, radius: 6 }],
      setDimensions: [{ entity: "c1", value: 6 }],
    });
    const circle = sketch.entities[0] as { radius: number };
    expect(circle.radius).toBe(6);
    expect(sketch.constraints[0].value).toBe(6);
  });

  it("adds geometry with coincident point reuse and constraints", () => {
    const sketch = sketchWithCircles();
    const result = applySketchEdits(sketch, {
      addEntities: [
        { kind: "line", p1: [0, 0], p2: [40, 0] },
        { kind: "line", p1: [40, 0], p2: [40, 20] },
        { kind: "circle", center: [20, 20], radius: 8, construction: true },
      ],
      addConstraints: [{ type: "horizontal", entity: "l" }],
    });
    expect(result.changed).toBe(true);
    // The second line reuses the shared (40, 0) point instead of duplicating it.
    expect(sketch.points.filter((p) => p.x === 40 && p.y === 0)).toHaveLength(1);
    expect(sketch.entities.filter((e) => e.kind === "circle").at(-1)).toMatchObject({ radius: 8, construction: true });
    expect(sketch.constraints.at(-1)?.type).toBe("horizontal");
  });

  it("moves points by id, from/to and delta", () => {
    const sketch = rectangle();
    const result = applySketchEdits(sketch, {
      movePoints: [{ id: "b", x: 120 }, { from: [0, 60], to: [0, 80] }, { index: 0, dx: -10, dy: -5 }],
    });
    expect(result.changed).toBe(true);
    expect(sketch.points.find((p) => p.id === "b")?.x).toBe(120);
    expect(sketch.points.find((p) => p.id === "d")?.y).toBe(80);
    expect(sketch.points[0]).toMatchObject({ x: -10, y: -5 });
  });

  it("deletes entities and prunes unreferenced points", () => {
    const sketch = sketchWithCircles();
    const result = applySketchEdits(sketch, { deleteEntities: ["c1", "c2"] });
    expect(result.changed).toBe(true);
    expect(sketch.points.map((p) => p.id)).toEqual(["p3", "p4"]);
  });

  it("fillets a rectangular corner with a tangent arc", () => {
    const sketch = rectangle();
    const result = applySketchEdits(sketch, { sketchFillet: { radius: 5, at: ["b"] } });
    expect(result.changed).toBe(true);
    const arc = sketch.entities.find((e) => e.kind === "arc");
    expect(arc).toBeTruthy();
    expect((arc as { radius: number }).radius).toBeCloseTo(5, 5);
    // The two lines touching b are trimmed back to the tangent points.
    const touching = sketch.entities.filter((e) => e.kind === "line" && ((e as { p1: string }).p1 === "b" || (e as { p2: string }).p2 === "b"));
    expect(touching).toHaveLength(0);
  });

  it("chamfers a corner with a straight cut", () => {
    const sketch = rectangle();
    const before = sketch.entities.length;
    const result = applySketchEdits(sketch, { sketchChamfer: { distance: 6, at: ["c"] } });
    expect(result.changed).toBe(true);
    expect(sketch.entities.length).toBe(before + 1);
  });

  it("offsets circles and closed line loops", () => {
    const circles = sketchWithCircles();
    applySketchEdits(circles, { offset: { distance: 1.5 } });
    expect((circles.entities[0] as { radius: number }).radius).toBe(6);

    const loop = rectangle();
    applySketchEdits(loop, { offset: { distance: 2 } });
    // Outward offset on a 100 × 60 rectangle: corners move to (-2, -2) … (102, 62).
    expect(loop.points.find((p) => p.id === "a")).toMatchObject({ x: -2, y: -2 });
    expect(loop.points.find((p) => p.id === "c")).toMatchObject({ x: 102, y: 62 });
  });

  it("patterns sketch geometry linearly", () => {
    const sketch = sketchWithCircles();
    const before = sketch.entities.length;
    applySketchEdits(sketch, { sketchPattern: { count: 3, spacing: 20, axis: "x" } });
    expect(sketch.entities.length).toBe(before * 3);
  });

  it("reports errors for impossible edits instead of throwing", () => {
    const sketch = rectangle();
    const result = applySketchEdits(sketch, { updateCircles: [{ x: 0, y: 0 }], setDimensions: [{ type: "radius", value: 4 }] });
    expect(result.changed).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it("reads points from arrays, objects and ids", () => {
    const sketch = rectangle();
    expect(readPoint([1, 2])).toEqual({ x: 1, y: 2 });
    expect(readPoint({ x: 3, y: 4 })).toEqual({ x: 3, y: 4 });
    expect(readPoint({ id: "b" }, sketch)).toEqual({ x: 100, y: 0 });
    expect(readPoint("missing", sketch)).toBeNull();
  });

  it("summarises a sketch with points, entities and constraints", () => {
    const summary = sketchSummary(sketchWithCircles(), true, 123.456);
    expect(summary).toMatchObject({ name: "Sketch1", closed: true, area: 123.456 });
    expect(summary.entities).toHaveLength(4);
    expect(summary.points).toHaveLength(4);
    expect(summary.constraints[0]).toMatchObject({ type: "radius", value: 4.5 });
  });
});
