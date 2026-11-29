/* Rich, model-facing context for the autonomous CAD agent.
 *
 * The topology summary answers "what shape is it"; this module answers "how was
 * it built and what is it doing": sketch geometry, feature parameters, assembly
 * placement and mates, variables/configurations/material and the live FEA
 * study with its solved results. Everything is compact JSON with rounded
 * numbers so a 6-step loop stays inside the context budget. */
import type { AnalysisStudy, Component, Feature, Mate, MeshData, Part, ProjectDocument } from "../model/types";
import { partMaterial } from "../analysis/materials";
import { sketchSummary } from "./sketchEdit";

const round = (value: number): number => Math.round(value * 1000) / 1000;

export interface RichContextParts {
  sketches?: unknown[];
  features?: unknown[];
  assembly?: unknown;
  variables?: { name: string; expression: string; value: number }[];
  configurations?: unknown;
  material?: unknown;
  fea?: unknown;
  recentActions?: string[];
}

/** Parameters worth showing the model (and editing through `edit-feature`). */
export function featureParams(feature: Feature): Record<string, unknown> {
  const p = feature.params ?? {};
  const out: Record<string, unknown> = {};
  for (const key of [
    "depth",
    "direction",
    "symmetric",
    "operation",
    "radius",
    "distance",
    "thickness",
    "angle",
    "mirrorPlane",
    "patternAxis",
    "patternCount",
    "patternSpacing",
    "circularAxis",
    "circularCount",
    "circularAngle",
    "draftAngle",
    "ribThickness",
    "helixDiameter",
    "helixPitch",
    "helixTurns",
    "holeDiameter",
    "holeDepth",
    "holeType",
    "throughAll",
    "sheetThickness",
    "bendRadius",
    "kFactor",
    "flangeAngle",
    "flangeLength",
    "faceIndex",
  ] as const) {
    const value = (p as Record<string, unknown>)[key];
    if (value !== undefined && value !== null) out[key] = value;
  }
  return out;
}

export function summarizeFeatures(part: Part): unknown[] {
  return part.features
    .filter((feature) => feature.type !== "imported")
    .map((feature) => ({
      id: feature.id,
      name: feature.name,
      type: feature.type,
      suppressed: feature.suppressed === true,
      sketch: part.sketches.find((s) => s.id === feature.sketchId)?.name,
      sketchId: feature.sketchId,
      params: featureParams(feature),
      error: feature.error,
    }));
}

export function summarizeSketches(part: Part | undefined, profile: (sketch: Part["sketches"][number]) => { closed: boolean; area: number; remainingArea: number }): unknown[] {
  if (!part) return [];
  return part.sketches.map((sketch) => {
    const info = profile(sketch);
    return sketchSummary(sketch, info.closed, info.remainingArea || info.area);
  });
}

export function summarizeAssembly(doc: ProjectDocument): unknown {
  const components = doc.components.map((component: Component) => ({
    id: component.id,
    name: component.name,
    part: doc.parts.find((p) => p.id === component.partId)?.name,
    position: component.position.map(round),
    rotation: component.rotation.map(round),
    fixed: component.fixed === true,
    visible: component.visible,
  }));
  const mates = doc.mates.map((mate: Mate) => ({
    id: mate.id,
    name: mate.name,
    type: mate.type,
    a: mate.a.componentId,
    b: mate.b.componentId,
    distance: mate.distance,
    angle: mate.angle,
    error: mate.error,
  }));
  return { components, mates, exploded: doc.exploded ?? 0 };
}

export function summarizeMaterial(part: Part | undefined): unknown {
  if (!part) return undefined;
  const material = partMaterial(part);
  return {
    id: part.materialId ?? null,
    name: material.name,
    E: material.E,
    nu: material.nu,
    yield: material.yield,
    density: material.density,
    conductivity: material.conductivity,
    custom: part.materialOverride ? Object.keys(part.materialOverride).filter((k) => part.materialOverride?.[k as keyof NonNullable<Part["materialOverride"]>] !== undefined) : [],
  };
}

export function summarizeConfigurations(doc: ProjectDocument, part: Part | undefined): unknown {
  if (!part) return undefined;
  const configs = (part.configurations ?? []).map((config) => ({
    id: config.id,
    name: config.name,
    variables: config.variables,
    suppressed: config.suppressed
      .map((id) => part.features.find((f) => f.id === id)?.name ?? id),
  }));
  void doc;
  return {
    active: (part.configurations ?? []).find((c) => c.id === part.activeConfigurationId)?.name ?? "Default",
    items: configs,
  };
}

/** Study geometry + boundary conditions + the persisted solve summary. */
export function summarizeStudy(study: AnalysisStudy | undefined, part: Part | undefined): unknown {
  if (!study) return null;
  const summary = study.resultSummary ?? {};
  const material = part && study.partId === part.id ? partMaterial(part) : undefined;
  return {
    id: study.id,
    name: study.name,
    type: study.analysisType ?? "static",
    status: study.status,
    stale: study.stale === true,
    meshSize: study.meshSize,
    meshKind: study.meshKind ?? "hex",
    mesh: study.meshStats,
    material: material ? { id: part?.materialId ?? study.materialId, E: material.E, nu: material.nu, yield: material.yield } : study.materialId,
    supports: study.supports.map((support) => ({ faceIndex: support.faceIndex, kind: support.kind ?? "fixed", dofs: support.dofs })),
    loads: study.loads.map((load) => ({
      type: load.type,
      faceIndex: load.faceIndex,
      magnitude: load.magnitude,
      direction: load.direction,
      secondary: load.secondary,
    })),
    localSizing: study.localSizing ?? [],
    results: study.status === "solved" && !study.stale
      ? {
          maxStress: summary.maxStress,
          maxDisplacement: summary.maxDisplacement,
          safetyFactor: summary.safetyFactor,
          reaction: [summary.reactionX, summary.reactionY, summary.reactionZ],
          f1: summary.f1,
          buckling: summary.buckling,
        }
      : undefined,
    error: study.error,
  };
}

/** Everything the agent needs beyond the viewport JPEG + B-Rep topology. */
export function buildRichContext(
  doc: ProjectDocument,
  part: Part | undefined,
  study: AnalysisStudy | undefined,
  options: {
    profile: (sketch: Part["sketches"][number]) => { closed: boolean; area: number; remainingArea: number };
    recentActions?: string[];
    extraFrequencies?: number[];
  },
): RichContextParts {
  return {
    sketches: summarizeSketches(part, options.profile),
    features: part ? summarizeFeatures(part) : [],
    assembly: summarizeAssembly(doc),
    variables: (doc.variables ?? []).map((v) => ({ name: v.name, expression: v.expression, value: round(v.value) })),
    configurations: summarizeConfigurations(doc, part),
    material: summarizeMaterial(part),
    fea: summarizeStudy(study, part),
    recentActions: (options.recentActions ?? []).slice(-15),
  };
}

/** Detect the sketch a feature consumes (profile, loft sections or sweep path). */
export function featureSketchId(part: Part, feature: Feature | undefined): string | undefined {
  if (!feature) return undefined;
  return feature.sketchId ?? feature.params?.profileSketchIds?.[0] ?? feature.params?.pathSketchId;
}

/** Volume / bbox / faces one-liner for the observation block. */
export function meshSummary(mesh: MeshData | undefined): string {
  if (!mesh) return "no body";
  return `${round(mesh.volume)} mm³ · bbox [${mesh.bbox.min.map(round).join(", ")}] → [${mesh.bbox.max.map(round).join(", ")}] · ${mesh.faces.length} faces / ${mesh.edges.length} edges`;
}
