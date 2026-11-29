import { describe, expect, it } from "vitest";
import {
  isRetryableFailure,
  MAX_AGENT_STEPS,
  observationText,
  parseAgentReply,
  RecentActions,
  systemPrompt,
  type AiObservation,
} from "../src/ai/agent";
import { buildRichContext, summarizeFeatures, summarizeStudy } from "../src/ai/context";
import { createDocument, createPart } from "../src/model/defaults";
import type { AnalysisStudy, Sketch } from "../src/model/types";

function study(overrides: Partial<AnalysisStudy> = {}): AnalysisStudy {
  return {
    id: "study1",
    name: "Static 1",
    partId: "part1",
    materialId: "aisi1020",
    meshSize: 5,
    supports: [{ id: "s1", faceIndex: 2, face: { faceIndex: 2, surface: "plane", point: [0, 0, 0], normal: [-1, 0, 0] } }],
    loads: [{ id: "l1", type: "force", faceIndex: 4, face: { faceIndex: 4, surface: "plane", point: [60, 0, 0], normal: [1, 0, 0] }, magnitude: 500, direction: [-1, 0, 0], label: "force 500" }],
    status: "solved",
    analysisType: "static",
    resultSummary: { maxStress: 61.35, maxDisplacement: 0.102, safetyFactor: 4.07, reactionX: 500, reactionY: 0, reactionZ: 0, f1: 0, buckling: 0 },
    ...overrides,
  };
}

function sketch(): Sketch {
  return {
    id: "sk1",
    name: "Sketch1",
    plane: { kind: "top", name: "Top Plane", origin: [0, 0, 0], u: [1, 0, 0], v: [0, 0, -1], n: [0, 1, 0] },
    points: [
      { id: "p0", x: -30, y: -10 },
      { id: "p1", x: 30, y: -10 },
      { id: "p2", x: 30, y: 10 },
      { id: "p3", x: -30, y: 10 },
    ],
    entities: [
      { id: "l1", kind: "line", p1: "p0", p2: "p1" },
      { id: "l2", kind: "line", p1: "p1", p2: "p2" },
      { id: "l3", kind: "line", p1: "p2", p2: "p3" },
      { id: "l4", kind: "line", p1: "p3", p2: "p0" },
    ],
    constraints: [{ id: "c1", type: "distance", entity: "l1", value: 60 }],
    visible: false,
  };
}

describe("agent reply protocol", () => {
  it("parses done:false, done:true and a missing done flag", () => {
    expect(parseAgentReply('{"message":"more","done":false,"commands":[{"action":"box","params":{}}]}')).toMatchObject({
      message: "more",
      done: false,
    });
    expect(parseAgentReply('{"message":"ok","done":true,"commands":[]}')).toMatchObject({ done: true, commands: [] });
    // Single-turn compatibility: no `done` finishes after the batch.
    expect(parseAgentReply('{"message":"ok","commands":[{"action":"fillet"}]}').done).toBe(true);
  });

  it("strips code fences and surrounding prose", () => {
    const reply = parseAgentReply('Here you go:\n```json\n{"message":"hi","done":false,"commands":[]}\n```\nThanks');
    expect(reply.message).toBe("hi");
    expect(reply.done).toBe(false);
  });

  it("rejects commands without an action string", () => {
    const reply = parseAgentReply('{"message":"x","commands":[{"params":{}},{"action":"cut","params":{"depth":2}},null]}');
    expect(reply.commands).toEqual([{ action: "cut", params: { depth: 2 } }]);
  });

  it("falls back to plain text when the reply is not JSON", () => {
    const reply = parseAgentReply("I could not do that.");
    expect(reply.commands).toEqual([]);
    expect(reply.done).toBe(true);
    expect(reply.message).toBe("I could not do that.");
  });
});

describe("retry classification", () => {
  it("treats 429, 503 and network failures as retryable", () => {
    expect(isRetryableFailure(new TypeError("Failed to fetch"))).toBe(true);
    expect(isRetryableFailure(new Error("HTTP 503"))).toBe(true);
    expect(isRetryableFailure(new Error("Resource exhausted (429)"))).toBe(true);
    expect(isRetryableFailure(new Error("The model is overloaded."))).toBe(true);
  });

  it("does not retry a validation error", () => {
    expect(isRetryableFailure(new Error("API key not valid"))).toBe(false);
    expect(isRetryableFailure(new Error("HTTP 400 INVALID_ARGUMENT"))).toBe(false);
  });
});

describe("recent actions memory", () => {
  it("keeps only the newest 15 entries and compacts command batches", () => {
    const log = new RecentActions();
    for (let i = 0; i < 20; i++) log.push(`Activity: step-${i}`);
    const entries = log.toArray();
    expect(entries).toHaveLength(15);
    expect(entries[0]).toBe("Activity: step-5");
    expect(entries.at(-1)).toBe("Activity: step-19");

    log.pushCommands([{ action: "box", params: { length: 10 } }, { action: "fillet", params: { radius: 2 } }]);
    expect(log.toArray().at(-1)).toBe('AI applied: box {"length":10} + fillet {"radius":2}');
    log.clear();
    expect(log.toArray()).toEqual([]);
  });

  it("truncates very long entries", () => {
    const log = new RecentActions();
    log.push("x".repeat(400));
    expect(log.toArray()[0].length).toBeLessThanOrEqual(240);
  });
});

describe("observations", () => {
  it("carries the step result, the errors and the current state", () => {
    const observation: AiObservation = {
      applied: 2,
      failed: 1,
      errors: [{ action: "fea-solve", error: "no support" }],
      summary: "9,600 mm³ · SF 4.07",
      state: { volume: 9600, faces: 6 },
    };
    const text = observationText(1, observation, observation.state);
    expect(text).toContain("AGENT OBSERVATION (after step 1)");
    expect(text).toContain('"applied":2');
    expect(text).toContain("no support");
    expect(text).toContain("9,600 mm³");
    expect(text).toContain('"volume":9600');
    expect(text).toContain("done:true");
  });

  it("documents the six-step budget and every new command in the prompt", () => {
    const prompt = systemPrompt(createDocument());
    expect(prompt).toContain("AGENT PROTOCOL");
    expect(prompt).toContain('"done":true|false');
    expect(MAX_AGENT_STEPS).toBe(6);
    for (const command of [
      "create-sketch",
      "edit-sketch",
      "edit-feature",
      "delete-feature",
      "suppress-feature",
      "rename-feature",
      "rollback",
      "reference-axis",
      "insert-part",
      "insert-toolbox",
      "move-component",
      "fix-component",
      "delete-mate",
      "interference-check",
      "fea-study",
      "fea-bc",
      "fea-load",
      "fea-mesh",
      "fea-solve",
      "fea-result",
      "export",
    ]) {
      expect(prompt).toContain(command);
    }
    expect(prompt).toContain("al6061 (Aluminum 6061-T6)");
  });
});

describe("rich agent context", () => {
  it("summarises features with their live parameters and sketch", () => {
    const part = createPart("Plate", 0);
    const sketchData = sketch();
    part.sketches.push(sketchData);
    part.features.push({
      id: "f1",
      type: "extrude",
      name: "Boss-Extrude1",
      sketchId: "sk1",
      params: { depth: 12, direction: 1, operation: "new" },
    });
    const features = summarizeFeatures(part) as { name: string; sketch: string; params: Record<string, unknown> }[];
    expect(features[0]).toMatchObject({ name: "Boss-Extrude1", sketch: "Sketch1", params: { depth: 12, direction: 1 } });
  });

  it("hides stale FEA results and reports the boundary conditions", () => {
    const solved = summarizeStudy(study(), undefined) as Record<string, unknown>;
    expect(solved.status).toBe("solved");
    expect((solved.results as Record<string, number>).safetyFactor).toBe(4.07);
    expect(solved.supports).toHaveLength(1);
    expect(solved.loads).toHaveLength(1);

    const stale = summarizeStudy(study({ stale: true }), undefined) as Record<string, unknown>;
    expect(stale.stale).toBe(true);
    expect(stale.results).toBeUndefined();
  });

  it("builds sketches, features, assembly, material and FEA in one payload", () => {
    const doc = createDocument();
    const part = doc.parts[0];
    const sketchData = sketch();
    part.sketches.push(sketchData);
    part.features.push({ id: "f1", type: "extrude", name: "Boss-Extrude1", sketchId: "sk1", params: { depth: 10 } });
    part.materialId = "al6061";
    doc.variables = [{ id: "v1", name: "L", expression: "100", value: 100 }];
    doc.components.push({ id: "cmp1", partId: part.id, name: "Plate1", position: [0, 0, 0], rotation: [0, 0, 0], visible: true, fixed: true });
    doc.analyses.push(study({ partId: part.id }));

    const rich = buildRichContext(doc, part, doc.analyses[0], {
      profile: () => ({ closed: true, area: 1200, remainingArea: 1200 }),
      recentActions: ["Activity: sample"],
    }) as Record<string, unknown>;
    expect((rich.sketches as unknown[]).length).toBe(1);
    expect((rich.features as unknown[]).length).toBe(1);
    expect((rich.assembly as { components: unknown[] }).components).toHaveLength(1);
    expect((rich.material as { name: string }).name).toBe("Aluminum 6061-T6");
    expect((rich.variables as unknown[])[0]).toMatchObject({ name: "L", value: 100 });
    expect((rich.fea as { status: string }).status).toBe("solved");
    expect(rich.recentActions).toEqual(["Activity: sample"]);
  });
});
