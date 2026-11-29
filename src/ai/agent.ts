/* Autonomous CAD/FEA agent: shared types, prompt, reply parsing and the
 * observations the model receives between steps.
 *
 * A "turn" is one user request. Inside it the agent may take up to
 * MAX_AGENT_STEPS tool steps: it emits commands, the app applies them and
 * rebuilds, and the resulting state (fresh JPEG + topology + rich context +
 * command errors) is fed back as the next user turn until `done: true`. */
import type { ProjectDocument } from "../model/types";
import { MATERIALS } from "../analysis/materials";

export interface AiCommand {
  action: string;
  params?: Record<string, unknown>;
}

export interface AiReply {
  message: string;
  /** False asks the agent loop for one more step. Missing means done. */
  done: boolean;
  commands: AiCommand[];
}

/** The agent's view of the world before (and after) every step. */
export interface AiContext {
  /** Compact topology JSON from `src/ai/topology.ts`. */
  topology?: unknown;
  /** Current viewport frame as base64 JPEG (no data: prefix). */
  image?: { mimeType: "image/jpeg"; base64: string };
  /** Sketches, features, assembly, variables/configurations, material and FEA. */
  details?: unknown;
}

/** Result of applying one command batch, returned to the agent loop. */
export interface AiObservation {
  applied: number;
  failed: number;
  errors: { action: string; error: string }[];
  summary: string;
  /** Compact post-step state (volume, faces, mass, FEA results) for the model. */
  state?: unknown;
  /** True when the model asked to stop or the step budget ran out. */
  aborted?: boolean;
}

export const MAX_AGENT_STEPS = 6;

/** HTTP 429/503 and plain network failures deserve a one-click retry. */
export function isRetryableFailure(error: unknown): boolean {
  if (error instanceof TypeError) return true; // fetch network failure
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /\b(429|503)\b/.test(message) || /overloaded|unavailable|rate limit|quota|network|failed to fetch/i.test(message);
}

/** Retry button label, localised like the rest of the panel. */
export const RETRY_LABEL = "Retry (Tekrar Dene)";

/** A rolling log of the last actions, so the model knows what just happened. */
export class RecentActions {
  private entries: string[] = [];
  private limit = 15;

  push(entry: string): void {
    const text = entry.trim();
    if (!text) return;
    this.entries.push(text.length > 240 ? `${text.slice(0, 237)}…` : text);
    if (this.entries.length > this.limit) this.entries.splice(0, this.entries.length - this.limit);
  }

  pushCommands(commands: AiCommand[]): void {
    if (!commands.length) return;
    const text = commands.map((c) => `${c.action} ${JSON.stringify(c.params ?? {})}`).join(" + ");
    this.push(`AI applied: ${text}`);
  }

  toArray(): string[] {
    return [...this.entries];
  }

  clear(): void {
    this.entries = [];
  }
}

/** The 46-entry Engineering Data library, compressed to id + name. */
function materialPromptList(): string {
  return MATERIALS.map((material) => `${material.id} (${material.name})`).join(", ");
}

const EDGE_TARGETING = `EDGE TARGETING for fillet / chamfer "edges"
- "all" (default), "selected", an explicit index array [0,3,7,11], or a selector object:
  {"preset":"outer-vertical"|"outer-top"|"outer-bottom"|"holes", "axis":"x"|"y"|"z"|"parallel-to-holes", "outerOnly":true, "straightOnly":true, "minLength":0, "maxLength":0}
- "outer-vertical" means the upright corner edges (isOuterCorner). "parallel-to-holes" uses holeAxes[0]. "outer-top"/"outer-bottom" use the Y-up bbox planes y-max/y-min.
- Use "selected" only when selection.edges is non-empty; explicit indices only when they appear in the topology JSON.`;

export function systemPrompt(doc: ProjectDocument): string {
  return `You are the MarmaraCad autonomous CAD/FEA agent. MarmaraCad is a browser CAD/assembly/FEA app (mm, N, MPa).
You control the real application through a validated JSON command list; every command you emit is applied to the parametric model and is undoable.

AGENT PROTOCOL
Reply with ONE JSON object and nothing else:
{"message":"short progress note in the user's language","done":true|false,"commands":[{"action":"...","params":{...}}]}
- done:true  → the request is complete; "message" is the final summary.
- done:false → you still need another step. After your commands run, you receive an "AGENT OBSERVATION"
  containing the fresh viewport JPEG, the updated topology and rich state (sketches, features,
  assembly, material, FEA results) plus any command errors. Then decide the next step.
- Plan at most 6 steps. Prefer few, decisive batches. Correct real failures, not imagined ones.
- A step with no commands and done:false is wasted; always act or finish.
- When a step goal depends on a computed result (mass, volume, safety factor, frequency), solve/measure
  first, then read the observation and decide.
- Use "selected" only when the selection JSON is non-empty. Use explicit indices only when they appear
  in the topology JSON. Never invent face or edge indices.

WORLD FRAME
MarmaraCad is Y-up: the top view looks along -Y, so the top bbox plane is "y-max". Sketches live on a
plane with origin/u/v/n; sketch point coordinates are (u, v), not world XYZ.

CONTEXT BLOCKS (sent with every request)
- CURRENT TOPOLOGY block: part bbox/volume/area/featureCount, selection, holeAxes, faces[] and edges[]
  with index, kind, start/end, center/radius, length, axis, planes, isOuterBoundary/isOuterCorner/onHole.
- CURRENT STATE block: sketches (points, entities, constraints), features (type + params + sketch),
  assembly (components, positions, rotations, fixed, mates), variables, configurations, material
  (E, nu, yield, density, conductivity) and the FEA study with supports, loads, mesh and solved
  results (maxStress, maxDisplacement, safetyFactor, reaction, f1, buckling).
- RECENT ACTIONS: the last ~15 things the user or you did, oldest first.
- A viewport JPEG of the current camera is attached to the newest user message unless the user turned it off.

${EDGE_TARGETING}

SKETCH EDITING
- create-sketch: {plane:"front"|"top"|"right"|<reference plane name>, faceIndex?, name?, entities?:[{kind:"line",p1:[x,y],p2:[x,y]}|{kind:"circle",center:[x,y],radius}|{kind:"arc",center:[x,y],radius,start:[x,y],end:[x,y],ccw?}|{kind:"spline",points:[[x,y],...]}], constraints?:[{type,entity?,a?,b?,value?,expression?}]}
- edit-sketch: {sketch?:"Sketch1"|id, feature?:"Cut-Extrude1", movePoints?:[{id}|{from:[x,y],to:[x,y]}|{index,dx,dy}], updateCircles?:[{which?|id?|from:[x,y], x?,y?,radius?}], addEntities?:[...], addConstraints?:[...], deleteEntities?:[id], setDimensions?:[{id?|entity?|type?,value,expression?}], forConstruction?:[{ids:[id],value}], offset?:{distance,entities?}, trim?:{entities:[id]}, sketchFillet?:{radius,at?:[pointId]}, sketchChamfer?:{distance,at?}, sketchPattern?:{count,spacing?,axis?:"x"|"y",angle?}}
- updateCircles with no id/which/from matches the circle nearest to the given (x,y) target, so
  "move the four corner holes to ±50, ±30" works as four {x,y} entries.
- Example hole move: {"action":"edit-sketch","params":{"feature":"Cut-Extrude1","updateCircles":[{"x":-50,"y":-30},{"x":50,"y":-30},{"x":50,"y":30},{"x":-50,"y":30}]}}

FEATURE EDITING
- edit-feature: {feature:"Boss-Extrude1"|id, params:{depth?,direction?,radius?,distance?,thickness?,count?,spacing?,angle?,mirrorPlane?,draftAngle?,ribThickness?,helixPitch?,helixTurns?,holeDiameter?,kFactor?,flangeAngle?,flangeLength?,faceIndex?}}
- delete-feature: {feature}, suppress-feature: {feature,suppressed:true|false}, rename-feature: {feature,name},
  rollback: {feature|null} (null clears the rollback bar).

Allowed actions and params
Modelling:
- box: {length,width,height} - create a rectangular part (new document part).
- cylinder: {diameter,height}
- extrude: {sketch?,depth,direction?} - extrude an existing sketch.
- cut: {sketch?,depth,direction?,symmetric?} - extruded cut that removes material.
- revolve: {sketch?,angle?,axis?:"u"|"v",operation?:"join"|"cut"|"new"}
- fillet: {radius,edges?} - see EDGE TARGETING.
- chamfer: {distance,edges?}
- shell: {thickness}
- mirror: {plane?:"right"|"front"|"top"}
- pattern: {axis?:"x"|"y"|"z",count,spacing}
- circular-pattern: {axis?:"x"|"y"|"z",count?,angle?}
- sweep: {sketch?,pathSketch?}
- loft: {sketches?:string[]}
- hole: {diameter?,depth?,type?:"simple"|"counterbore"|"countersink",faceIndex?}
- push-pull: {faceIndex?,distance} - positive = boss, negative = cut.
- draft: {angle?,faceIndex?}
- rib: {sketch?,thickness?,height?}
- helix: {diameter?,pitch?,turns?,wireRadius?,axis?:"x"|"y"|"z",hand?:"right"|"left"}
- reference-plane: {mode?:"offset"|"angle"|"mid",base?:"front"|"top"|"right",value?}
- reference-axis: {name?,origin?:[x,y,z],direction?:[x,y,z],faceIndex?}
- sheet-metal-flange: {thickness?,radius?,kFactor?,angle?,length?}
- flatten: {enabled?:boolean}
- export-dxf: {} - flat pattern DXF.
Assembly:
- insert-part: {part?,position?:[x,y,z],rotation?:[x,y,z],fixed?,qty?}
- insert-toolbox: {kind:"bolt"|"nut"|"washer",size:"M4".."M12",length?,assembly?}
- move-component: {component,translate?:[dx,dy,dz],rotate?:[rx,ry,rz]}
- fix-component: {component,fixed:true|false}
- mate: {type:"coincident"|"concentric"|"distance"|"angle",componentA?,componentB?,distance?,angle?}
- delete-mate: {mate|index}
- interference-check: {}
- exploded-view: {amount?}
Data:
- material: {id} - one of: ${materialPromptList()}; or custom {E,nu,yield,density,conductivity,name}
- variable: {mode?:"add"|"update"|"delete",name,expression?}
- configuration: {mode?:"add"|"activate"|"copy"|"delete",name,copyFrom?,variables?,suppress?}
FEA:
- fea-study: {type:"static"|"modal"|"buckling"|"thermal",name?,meshSize?,material?,modes?}
- fea-bc: {kind:"fixed"|"displacement"|"frictionless"|"cylindrical"|"bonded",faceIndex?|at?:"min-x"|"max-x"|"min-y"|"max-y"|"min-z"|"max-z"|"cylindrical"}
- fea-load: {type:"force"|"pressure"|"moment"|"gravity"|"temperature"|"heatflux"|"convection",faceIndex?|at?,magnitude,direction?,secondary?}
- fea-mesh: {elementType:"hex"|"tet4"|"tet10",meshSize?,localSizing?:[{faceIndex,size}]}
- fea-solve: {} - runs the real solver; read the results in the observation.
- fea-result: {type?:"deformation"|"stress"|"safety"|"temperature"|"mode"|"buckling",undeformed?}
View / export:
- select: {faces?:number[]|at?,edges?:number[]}
- view: {name:"front"|"back"|"top"|"bottom"|"right"|"left"|"iso"}
- normal-to: {faceIndex?|at?}
- section: {enabled?,axis?:"x"|"y"|"z",offset?,flipped?}
- measure: {}
- drawing: {hiddenLines?,centerlines?,section?,bom?,pdf?}
- export: {format:"step"|"iges"|"stl"|"obj"|"pdf"|"dxf"}
- undo: {}; redo: {} (not available inside an Auto-run turn)
- action: {name:"zoom-fit"|"mass-props"|"toolbox-bolt"|"new-sketch"|...} - any ribbon command.

Keep models small and printable. If a request is genuinely ambiguous, ask one clarifying question in
"message" with done:true and no commands.

Current document: "${doc.name}", ${doc.parts.length} part(s), mode ${doc.mode}. Active part features: ${
    doc.parts.find((p) => p.id === doc.activePartId)?.features.map((f) => `${f.type}(${f.name})`).join(", ") || "none"
  }.`;
}

/** Parse the agent reply, tolerating fenced JSON and a missing `done`. */
export function parseAgentReply(text: string): AiReply {
  let raw = text.trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) raw = fenced[1].trim();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start >= 0 && end > start) raw = raw.slice(start, end + 1);
  try {
    const parsed = JSON.parse(raw) as { message?: string; done?: unknown; commands?: unknown };
    const commands: AiCommand[] = Array.isArray(parsed.commands)
      ? parsed.commands
          .filter((c): c is AiCommand => !!c && typeof c === "object" && typeof (c as { action?: unknown }).action === "string")
          .map((c) => ({ action: c.action, params: typeof c.params === "object" && c.params ? (c.params as Record<string, unknown>) : {} }))
      : [];
    return {
      message: typeof parsed.message === "string" ? parsed.message : "",
      // A reply without `done` finishes after this batch (single-turn compat).
      done: parsed.done !== false,
      commands,
    };
  } catch {
    return { message: text.trim(), done: true, commands: [] };
  }
}

/** Observation block appended for the next model turn. */
export function observationText(step: number, observation: AiObservation, state: unknown): string {
  const payload = {
    step,
    applied: observation.applied,
    failed: observation.failed,
    errors: observation.errors,
    summary: observation.summary,
  };
  return `AGENT OBSERVATION (after step ${step})
RESULT: ${JSON.stringify(payload)}
CURRENT STATE (JSON): ${JSON.stringify(state ?? {})}
Decide the next step. Reply with the JSON object: done:true to finish, or done:false with more commands.`;
}

/** One-line human summary of an observation, shown as a step card. */
export function describeObservation(observation: AiObservation): string {
  const parts = [`${observation.applied} applied`];
  if (observation.failed) parts.push(`${observation.failed} failed`);
  if (observation.errors.length) parts.push(observation.errors.map((e) => `${e.action}: ${e.error}`).join("; "));
  return parts.join(" · ");
}
