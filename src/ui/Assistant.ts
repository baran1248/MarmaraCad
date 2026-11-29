/* Gemini-powered autonomous CAD/FEA agent.
 *
 * The API key never leaves this device: it is stored in localStorage (and
 * optionally a first-party cookie) and calls go straight from the browser to
 * Google's Generative Language API. The system prompt teaches the model the
 * MarmaraCad command schema; with Auto-run enabled the assistant becomes a
 * real tool-calling loop: it applies commands, rebuilds, and feeds the new
 * viewport frame + topology + state back until `done: true` (max 6 steps).
 * Every multi-step turn is one undo entry. */
import type { ProjectDocument } from "../model/types";
import { createDocument } from "../model/defaults";
import {
  isRetryableFailure,
  MAX_AGENT_STEPS,
  observationText,
  parseAgentReply,
  RETRY_LABEL,
  systemPrompt,
  type AiCommand,
  type AiContext,
  type AiObservation,
  type AiReply,
} from "../ai/agent";
import { escapeHtml } from "../utils/misc";
import { icon } from "./icons";

export { systemPrompt } from "../ai/agent";
export type { AiCommand, AiContext, AiObservation, AiReply } from "../ai/agent";

export interface AssistantOptions {
  /** Manual mode: the Apply button hands the batch to the app. */
  onCommands: (commands: AiCommand[], message: string) => void;
  onStatus?: (text: string) => void;
  /** Called once per request, right before the network call. */
  context?: () => AiContext | Promise<AiContext>;
  /** Agent mode: apply a batch, rebuild, and report what happened. */
  apply?: (commands: AiCommand[]) => Promise<AiObservation>;
  /** One undo entry for the whole multi-step turn. */
  beginTransaction?: () => void;
  endTransaction?: () => Promise<void>;
}

const KEY_STORAGE = "marmaracad.gemini.apiKey";
const MODEL_STORAGE = "marmaracad.gemini.model";
const THINK_STORAGE = "marmaracad.gemini.thinking";
const VIEW_STORAGE = "marmaracad.gemini.sendView";
const AUTO_STORAGE = "marmaracad.gemini.autoRun";
const COOKIE = "marmaracad_gemini_key";

/** Public-facing names used by the panel; `hydrogen` is the default. */
const DEFAULT_MODEL = "hydrogen";
const DEFAULT_MODEL_ID = "gemini-2.5-flash";
const THINK_LEVELS: Record<string, string> = { low: "low", mid: "medium", high: "high" };
const THINK_BUDGETS: Record<string, number> = { low: 1024, mid: 8192, high: 24576 };

/** Google split thinking controls between model generations:
 *  Gemini 3/4 and every hydrogen alias use `thinkingLevel`, 2.5 uses a token
 *  `thinkingBudget`, and older models reject the whole `thinkingConfig` object. */
export function thinkingConfigFor(modelId: string, thinking: string): Record<string, unknown> | undefined {
  if (/gemini-[34]/i.test(modelId) || /hydrogen/i.test(modelId)) {
    return { thinkingLevel: THINK_LEVELS[thinking] ?? "medium" };
  }
  if (/gemini-2\.5/i.test(modelId)) return { thinkingBudget: THINK_BUDGETS[thinking] ?? 8192 };
  return undefined;
}

/** A request failure that remembers its HTTP status for the Retry button. */
class AiRequestError extends Error {
  status?: number;
  retryable: boolean;
  constructor(message: string, status?: number, retryable = false) {
    super(message);
    this.status = status;
    this.retryable = retryable;
  }
}

/** Numeric version of a Gemini model id, used to prefer the newest alias. */
function modelVersion(id: string): number {
  const match = /gemini-(\d+)(?:\.(\d+))?/i.exec(id);
  if (!match) return -1;
  return Number(match[1]) + Number(match[2] ?? 0) / 100;
}

function newestModel(models: { id: string; label: string }[]): { id: string; label: string } | undefined {
  return [...models].sort((a, b) => modelVersion(b.id) - modelVersion(a.id) || a.id.localeCompare(b.id))[0];
}

function readCookie(name: string): string | null {
  const match = document.cookie.split(";").map((p) => p.trim()).find((p) => p.startsWith(name + "="));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : null;
}

export class Assistant {
  private root: HTMLElement;
  private options: AssistantOptions;
  private key = "";
  private model = DEFAULT_MODEL;
  private modelId = DEFAULT_MODEL_ID;
  private thinking = "mid";
  private models: { id: string; label: string }[] = [];
  private messagesEl: HTMLElement | null = null;
  private keyInput: HTMLInputElement | null = null;
  private modelSelect: HTMLSelectElement | null = null;
  private thinkSelect: HTMLSelectElement | null = null;
  private viewInput: HTMLInputElement | null = null;
  private autoInput: HTMLInputElement | null = null;
  private stopBtn: HTMLButtonElement | null = null;
  private promptEl: HTMLTextAreaElement | null = null;
  private sendBtn: HTMLButtonElement | null = null;
  private stateEl: HTMLElement | null = null;
  private busy = false;
  private sendView = true;
  private autoRun = false;
  private listing = false;
  private lastListSignature = "";
  private lastPrompt = "";
  private agentStop = false;
  private abort: AbortController | null = null;
  private history: { role: "user" | "model"; text: string }[] = [];

  constructor(root: HTMLElement, options: AssistantOptions) {
    this.root = root;
    this.options = options;
    this.key = this.loadKey();
    this.model = localStorage.getItem(MODEL_STORAGE) || DEFAULT_MODEL;
    this.thinking = localStorage.getItem(THINK_STORAGE) || "mid";
    this.sendView = localStorage.getItem(VIEW_STORAGE) !== "0";
    this.autoRun = localStorage.getItem(AUTO_STORAGE) === "1";
    this.render();
    if (this.key) void this.refreshModels();
  }

  private loadKey(): string {
    try {
      const stored = localStorage.getItem(KEY_STORAGE);
      if (stored) return stored;
    } catch {
      /* storage can be disabled */
    }
    return readCookie(COOKIE) ?? "";
  }

  private saveKey(key: string): void {
    this.key = key;
    try {
      if (key) localStorage.setItem(KEY_STORAGE, key);
      else localStorage.removeItem(KEY_STORAGE);
    } catch {
      /* ignore quota/security errors */
    }
    if (key) document.cookie = `${COOKIE}=${encodeURIComponent(key)}; max-age=31536000; path=/; SameSite=Strict`;
    else document.cookie = `${COOKIE}=; max-age=0; path=/`;
  }

  get visible(): boolean {
    return this.root.classList.contains("visible");
  }

  toggle(open = !this.visible): void {
    this.root.classList.toggle("visible", open);
    if (open) this.promptEl?.focus();
  }

  setStatus(text: string): void {
    this.options.onStatus?.(text);
  }

  private render(): void {
    this.root.innerHTML = `
      <div class="ai-head">
        <span class="ai-logo">${icon("sparkles")}</span>
        <div class="ai-title">Gemini CAD agent<small id="ai-head-state">Local key · no server relay</small></div>
        <button class="ai-clear" id="ai-clear-chat" title="Clear the conversation history">Clear Chat</button>
        <button class="ai-stop" id="ai-stop" title="Stop the agent loop" hidden>${icon("square")}<span>Durdur</span></button>
        <button class="ai-close" title="Close">${icon("x")}</button>
      </div>
      <div class="ai-key">
        <input id="ai-key-input" type="password" placeholder="Gemini API key (stored locally)" autocomplete="off" spellcheck="false" />
        <div class="ai-key-row">
          <button class="btn primary" id="ai-key-save">Save key</button>
          <button class="btn" id="ai-key-clear">Clear API Key</button>
          <span class="ai-state" id="ai-key-state">No key</span>
        </div>
        <div class="ai-models">
          <select id="ai-model" title="Model">
            <option value="hydrogen">hydrogen (default)</option>
          </select>
          <select id="ai-thinking" title="Thinking level">
            <option value="low">low</option>
            <option value="mid" selected>mid (medium)</option>
            <option value="high">high</option>
          </select>
        </div>
        <label class="ai-auto" title="Apply commands, rebuild and feed the result back until the goal is complete (max 6 steps, one undo entry)">
          <input type="checkbox" id="ai-auto-run" />
          <span class="ai-auto-label">Otonom Ajan <b>Auto-run</b></span>
          <em>≤6</em>
        </label>
        <label class="ai-vision" title="Attach the current 3D viewport JPEG and the B-Rep topology JSON">
          <input type="checkbox" id="ai-send-view" checked />
          <span>Send viewport view</span>
          <b>JPEG</b>
        </label>
      </div>
      <div class="ai-scroll" id="ai-scroll">
        <div class="ai-msg bot">Ask in Turkish or English. With Auto-run I work in steps: build or edit, rebuild, inspect the new viewport and FEA results, then correct myself until the goal is met. The API key is stored only in this browser; no MarmaraCad server sees it.</div>
      </div>
      <div class="ai-chipbar">
        <button class="ai-chip" data-ai-prompt="Create a 80 x 40 x 20 mm plate">80×40×20 plate</button>
        <button class="ai-chip" data-ai-prompt="Add a 3 mm fillet to all edges">Fillet 3 mm</button>
        <button class="ai-chip" data-ai-prompt="Assign AISI 1020 steel">AISI 1020</button>
        <button class="ai-chip" data-ai-prompt="Set up a static study with a 500 N downward force and solve it; if the safety factor is below 2, thicken the plate and solve again">FEA ≥ 2</button>
      </div>
      <div class="ai-foot">
        <textarea id="ai-prompt" placeholder="Describe the goal…  (Ctrl+Enter to send)"></textarea>
        <button class="ai-send" id="ai-send" title="Send">${icon("arrow-up-from-line")}</button>
      </div>
      <div class="ai-hint">Model replies are validated; only the listed command actions are applied. Multi-step Auto-run turns undo with a single Ctrl+Z.</div>
    `;
    this.messagesEl = this.root.querySelector("#ai-scroll");
    this.keyInput = this.root.querySelector("#ai-key-input");
    this.modelSelect = this.root.querySelector("#ai-model");
    this.thinkSelect = this.root.querySelector("#ai-thinking");
    this.viewInput = this.root.querySelector("#ai-send-view");
    this.autoInput = this.root.querySelector("#ai-auto-run");
    this.stopBtn = this.root.querySelector("#ai-stop");
    this.promptEl = this.root.querySelector("#ai-prompt");
    this.sendBtn = this.root.querySelector("#ai-send");
    this.stateEl = this.root.querySelector("#ai-key-state");
    if (this.keyInput) this.keyInput.value = this.key;
    if (this.thinkSelect) this.thinkSelect.value = this.thinking;
    if (this.viewInput) this.viewInput.checked = this.sendView;
    if (this.autoInput) {
      this.autoInput.checked = this.autoRun;
      const label = this.root.querySelector(".ai-auto-label");
      if (label) label.classList.toggle("on", this.autoRun);
    }
    if (this.modelSelect) this.modelSelect.value = this.model;
    this.updateKeyState();
    this.root.querySelector(".ai-close")?.addEventListener("click", () => this.toggle(false));
    this.root.querySelector("#ai-clear-chat")?.addEventListener("click", () => this.clearChat());
    this.stopBtn?.addEventListener("click", () => this.stopAgent());
    this.root.querySelector("#ai-key-save")?.addEventListener("click", () => {
      const value = (this.keyInput?.value ?? "").trim();
      if (!value) {
        this.pushMessage("Paste a Gemini API key first.", "error");
        return;
      }
      this.saveKey(value);
      this.updateKeyState();
      this.setStatus("API key saved · listing models…");
      void this.refreshModels();
    });
    this.root.querySelector("#ai-key-clear")?.addEventListener("click", () => {
      this.saveKey("");
      if (this.keyInput) this.keyInput.value = "";
      this.models = [];
      this.renderModelOptions();
      this.updateKeyState();
      this.pushMessage("API key removed from localStorage and the cookie.", "bot");
    });
    this.modelSelect?.addEventListener("change", () => {
      this.model = this.modelSelect?.value ?? DEFAULT_MODEL;
      this.modelId = this.model === DEFAULT_MODEL ? this.defaultModelId() : this.model;
      // A failed request must never leak a dangling user turn into the next model.
      this.trimDanglingUser();
      try {
        localStorage.setItem(MODEL_STORAGE, this.model);
      } catch {
        /* ignore */
      }
      this.updateKeyState();
    });
    this.thinkSelect?.addEventListener("change", () => {
      this.thinking = this.thinkSelect?.value ?? "mid";
      try {
        localStorage.setItem(THINK_STORAGE, this.thinking);
      } catch {
        /* ignore */
      }
      this.updateKeyState();
    });
    this.viewInput?.addEventListener("change", () => {
      this.sendView = this.viewInput?.checked ?? true;
      try {
        localStorage.setItem(VIEW_STORAGE, this.sendView ? "1" : "0");
      } catch {
        /* ignore */
      }
      this.updateKeyState();
    });
    this.autoInput?.addEventListener("change", () => {
      this.autoRun = this.autoInput?.checked ?? false;
      const label = this.root.querySelector(".ai-auto-label");
      if (label) label.classList.toggle("on", this.autoRun);
      try {
        localStorage.setItem(AUTO_STORAGE, this.autoRun ? "1" : "0");
      } catch {
        /* ignore */
      }
      this.updateKeyState();
    });
    this.sendBtn?.addEventListener("click", () => void this.send());
    this.promptEl?.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        void this.send();
      }
    });
    this.root.querySelectorAll<HTMLElement>("[data-ai-prompt]").forEach((button) => {
      button.addEventListener("click", () => {
        if (!this.promptEl) return;
        this.promptEl.value = button.dataset.aiPrompt ?? "";
        void this.send();
      });
    });
    this.renderModelOptions();
  }

  private updateKeyState(): void {
    const mode = this.autoRun ? "agent" : "ask";
    if (this.stateEl) {
      this.stateEl.textContent = this.key
        ? `Key saved · ${this.model} · ${this.thinking} · ${this.sendView ? "viewport" : "text only"} · ${mode}`
        : "No key";
      this.stateEl.style.color = this.key ? "#2e7d5b" : "#96690c";
    }
    const head = this.root.querySelector("#ai-head-state");
    if (head) head.textContent = `${this.key ? "Local key" : "No key"} · ${this.model} · ${this.thinking} · ${this.sendView ? "vision" : "text"} · ${mode}`;
  }

  /** `hydrogen` is the visible default. Prefer an exact `hydrogen` id, then the
   *  newest `/hydrogen/i` alias (e.g. `gemini-4-hydrogen`), and only fall back
   *  to a flash model when the API lists no hydrogen variant at all. */
  private defaultModelId(): string {
    if (this.models.some((m) => m.id === DEFAULT_MODEL)) return DEFAULT_MODEL;
    const newestHydrogen = newestModel(this.models.filter((m) => /hydrogen/i.test(m.id)));
    if (newestHydrogen) return newestHydrogen.id;
    const newestFlash = newestModel(this.models.filter((m) => /flash/i.test(m.id)));
    return newestFlash?.id ?? this.models[0]?.id ?? DEFAULT_MODEL_ID;
  }

  private renderModelOptions(): void {
    if (!this.modelSelect) return;
    const resolved = this.defaultModelId();
    const recommended: { id: string; label: string }[] = [
      { id: DEFAULT_MODEL, label: resolved === DEFAULT_MODEL ? "hydrogen (default)" : `hydrogen (default · ${resolved})` },
    ];
    const recommendedIds = new Set([DEFAULT_MODEL]);
    // Gemini 4 and every hydrogen alias are the recommended picks.
    for (const model of this.models) {
      if (model.id === DEFAULT_MODEL) continue;
      if (/hydrogen/i.test(model.id) || /gemini-4/i.test(model.id)) {
        recommended.push(model);
        recommendedIds.add(model.id);
      }
    }
    const rest = this.models.filter((model) => !recommendedIds.has(model.id));
    const option = (model: { id: string; label: string }) =>
      `<option value="${escapeHtml(model.id)}">${escapeHtml(model.label)}</option>`;
    const groups = [`<optgroup label="Recommended">${recommended.map(option).join("")}</optgroup>`];
    if (rest.length) groups.push(`<optgroup label="All models">${rest.map(option).join("")}</optgroup>`);
    this.modelSelect.innerHTML = groups.join("");
    let selected = [...recommended, ...rest].find((model) => model.id === this.model) ?? recommended[0];
    if (!selected) {
      this.model = DEFAULT_MODEL;
      selected = recommended[0];
    }
    this.modelSelect.value = selected.id;
    this.model = selected.id;
    this.modelId = selected.id === DEFAULT_MODEL ? resolved : selected.id;
  }

  async refreshModels(): Promise<void> {
    if (!this.key || this.listing) return;
    this.listing = true;
    this.setStatus("Listing Gemini models…");
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(this.key)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { models?: { name: string; displayName?: string; supportedGenerationMethods?: string[] }[] };
      const models = (data.models ?? [])
        .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes("generateContent"))
        .map((m) => {
          const id = m.name.replace(/^models\//, "");
          return { id, label: m.displayName ?? id };
        });
      this.models = models;
      this.renderModelOptions();
      this.updateKeyState();
      const signature = models.map((m) => m.id).sort().join("|");
      const gemini4 = models.filter((m) => /gemini-4/i.test(m.id)).length;
      this.setStatus(`${models.length} model(s) · default ${this.modelId} · thinking ${this.thinking}`);
      // Listing the same models twice (key save + panel init) must not spam the chat.
      if (signature !== this.lastListSignature) {
        this.lastListSignature = signature;
        this.pushMessage(
          `${models.length} Gemini model(s) listed. Recommended: hydrogen (${this.modelId})${gemini4 ? ` + ${gemini4} Gemini 4 model(s)` : ""}. Thinking mid.`,
          "bot",
        );
      }
    } catch (error) {
      this.pushMessage(`Could not list models: ${error instanceof Error ? error.message : String(error)}`, "error");
      this.setStatus("Model listing failed");
    } finally {
      this.listing = false;
    }
  }

  private pushMessage(text: string, kind: "bot" | "user" | "error", commands?: AiCommand[]): void {
    if (!this.messagesEl) return;
    const el = document.createElement("div");
    el.className = `ai-msg ${kind === "error" ? "error" : kind}`;
    el.innerHTML = `<div>${escapeHtml(text)}</div>`;
    if (commands && commands.length) {
      const list = document.createElement("div");
      list.className = "ai-cmds";
      list.innerHTML = commands
        .map((c) => `<div class="ai-cmd">${icon("play")}<span>${escapeHtml(c.action)} ${escapeHtml(JSON.stringify(c.params ?? {}))}</span></div>`)
        .join("");
      el.appendChild(list);
      const apply = document.createElement("button");
      apply.className = "ai-apply";
      apply.textContent = `Apply ${commands.length} command(s)`;
      apply.addEventListener("click", () => {
        apply.disabled = true;
        apply.textContent = "Applied";
        this.options.onCommands(commands, text);
      });
      el.appendChild(apply);
    }
    this.messagesEl.appendChild(el);
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  }

  /** Error card with an optional one-click Retry that clears the card. */
  private pushError(text: string, retryPrompt?: string): void {
    if (!this.messagesEl) return;
    const el = document.createElement("div");
    el.className = "ai-msg error";
    el.innerHTML = `<div>${escapeHtml(text)}</div>`;
    if (retryPrompt) {
      const retry = document.createElement("button");
      retry.className = "ai-retry";
      retry.dataset.aiRetry = "1";
      retry.title = "Tekrar Dene";
      retry.textContent = RETRY_LABEL;
      retry.addEventListener("click", () => {
        el.remove();
        void this.send(retryPrompt);
      });
      el.appendChild(retry);
    }
    this.messagesEl.appendChild(el);
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  }

  /** One agent step card: what the model said and what the app did. */
  private pushStep(step: number, message: string, observation: AiObservation, final: boolean): void {
    if (!this.messagesEl) return;
    const el = document.createElement("div");
    el.className = `ai-msg bot ai-step${final ? " ai-step-final" : ""}`;
    el.dataset.step = String(step);
    const failed = observation.failed ? ` · ${observation.failed} failed` : "";
    const errors = observation.errors.length
      ? `<div class="ai-step-errors">${observation.errors.map((e) => `${escapeHtml(e.action)}: ${escapeHtml(e.error)}`).join("<br />")}</div>`
      : "";
    el.innerHTML = `<div class="ai-step-head">${final ? "Done" : `Step ${step}/${MAX_AGENT_STEPS}`} · ${observation.applied} applied${failed}${observation.summary ? ` · ${escapeHtml(observation.summary)}` : ""}</div>
      <div>${escapeHtml(message)}</div>${errors}`;
    this.messagesEl.appendChild(el);
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  }

  /** Drop a dangling user turn left behind by a failed request, so the next
   *  call never sends two `user` turns in a row (Google replies HTTP 400). */
  private trimDanglingUser(): void {
    while (this.history.length && this.history[this.history.length - 1].role === "user") this.history.pop();
  }

  private clearChat(): void {
    if (this.busy) return;
    this.history = [];
    this.lastPrompt = "";
    if (this.messagesEl) {
      this.messagesEl.innerHTML = "";
      this.pushMessage("Chat cleared. The next request starts a fresh conversation.", "bot");
    }
    this.setStatus("Chat cleared");
  }

  /** Stop the running loop: abort the in-flight request and skip further steps. */
  private stopAgent(): void {
    this.agentStop = true;
    this.abort?.abort();
    this.setStatus("Stopping the agent…");
  }

  private setBusyUi(busy: boolean): void {
    this.busy = busy;
    if (this.sendBtn) this.sendBtn.disabled = busy;
    if (this.stopBtn) this.stopBtn.hidden = !(busy && this.autoRun);
  }

  /** Google's error envelope carries the actionable reason in `error.message`. */
  private async readApiError(res: Response): Promise<{ status: number; message: string; raw: string }> {
    let raw = "";
    try {
      raw = await res.text();
      const data = JSON.parse(raw) as { error?: { message?: string } };
      if (data.error?.message) return { status: res.status, message: data.error.message, raw };
    } catch {
      /* non-JSON body keeps the HTTP status text */
    }
    return { status: res.status, message: `HTTP ${res.status} ${res.statusText}`, raw };
  }

  private postGenerate(body: unknown, signal?: AbortSignal): Promise<Response> {
    return fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.modelId)}:generateContent?key=${encodeURIComponent(this.key)}`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal },
    );
  }

  /** One model call with the 503 back-off and the thinkingConfig fallback. */
  private async requestOnce(body: { generationConfig: Record<string, unknown> }, signal?: AbortSignal): Promise<string> {
    let res = await this.postGenerate(body, signal);
    if (!res.ok) {
      let apiError = await this.readApiError(res);
      if (apiError.status === 503) {
        this.setStatus("Gemini is busy (503) · retrying in 1.5 s…");
        await new Promise((resolve) => setTimeout(resolve, 1500));
        res = await this.postGenerate(body, signal);
        if (!res.ok) apiError = await this.readApiError(res);
      } else if (apiError.status === 400 && body.generationConfig.thinkingConfig && /thinking/i.test(`${apiError.message} ${apiError.raw}`)) {
        this.setStatus("Model rejected thinkingConfig · retrying without it…");
        delete body.generationConfig.thinkingConfig;
        res = await this.postGenerate(body, signal);
        if (!res.ok) apiError = await this.readApiError(res);
      }
      if (!res.ok) {
        const retryable = apiError.status === 429 || apiError.status === 503 || apiError.status >= 500;
        throw new AiRequestError(apiError.message, apiError.status, retryable);
      }
    }
    const data = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    return data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
  }

  private async readContext(): Promise<AiContext | undefined> {
    try {
      return this.options.context ? await this.options.context() : undefined;
    } catch {
      return undefined;
    }
  }

  /** System instruction: prompt + rich state + live topology (topology last). */
  private systemInstruction(context: AiContext | undefined, doc: ProjectDocument): string {
    const state = context?.details ? `\n\nCURRENT STATE (JSON):\n${JSON.stringify(context.details)}` : "";
    const topology = context?.topology ? `\n\nCURRENT TOPOLOGY (JSON):\n${JSON.stringify(context.topology)}` : "";
    return systemPrompt(doc) + state + topology;
  }

  private buildBody(context: AiContext | undefined, doc: ProjectDocument): { systemInstruction: unknown; contents: unknown[]; generationConfig: Record<string, unknown> } {
    const image = this.sendView ? context?.image : undefined;
    const generationConfig: Record<string, unknown> = { temperature: 0.15, responseMimeType: "application/json" };
    const thinkingConfig = thinkingConfigFor(this.modelId, this.thinking);
    if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;
    const contents = this.history.map((entry, index) => {
      const parts: Record<string, unknown>[] = [{ text: entry.text }];
      // Only the newest user turn carries the frame; older turns stay text so
      // the conversation does not accumulate images.
      if (image && entry.role === "user" && index === this.history.length - 1) {
        parts.push({ inlineData: { mimeType: image.mimeType, data: image.base64 } });
      }
      return { role: entry.role, parts };
    });
    return {
      systemInstruction: { parts: [{ text: this.systemInstruction(context, doc) }] },
      contents,
      generationConfig,
    };
  }

  async send(promptOverride?: string): Promise<void> {
    if (this.busy) return;
    const prompt = (promptOverride ?? this.promptEl?.value ?? "").trim();
    if (!prompt) return;
    if (!this.key) {
      this.pushMessage("Add a Gemini API key first. It is stored locally and used only for direct API calls.", "error");
      this.keyInput?.focus();
      return;
    }
    const auto = this.autoRun && !!this.options.apply;
    this.trimDanglingUser();
    if (this.promptEl) this.promptEl.value = "";
    this.pushMessage(prompt, "user");
    this.history.push({ role: "user", text: prompt });
    this.lastPrompt = prompt;
    this.agentStop = false;
    this.abort = new AbortController();
    this.setBusyUi(true);
    this.setStatus(auto ? "Agent is thinking…" : "Gemini is thinking…");
    let step = 0;
    let failure: unknown = null;
    try {
      if (auto) this.options.beginTransaction?.();
      const debugDoc = (window as unknown as { __marmaracad?: { doc?: () => ProjectDocument } }).__marmaracad?.doc?.();
      let done = false;
      while (!done) {
        step += 1;
        const context = await this.readContext();
        const body = this.buildBody(context, debugDoc ?? createDocument());
        const text = await this.requestOnce(body, this.abort.signal);
        const reply = parseAgentReply(text);
        this.history.push({ role: "model", text });
        if (!auto) {
          if (reply.commands.length) this.pushMessage(reply.message, "bot", reply.commands);
          else this.pushMessage(reply.message || "I could not produce a command for that request.", "bot");
          done = true;
          break;
        }
        let observation: AiObservation = { applied: 0, failed: 0, errors: [], summary: "" };
        if (reply.commands.length) {
          // The app applies, rebuilds and reports; this is the tool call.
          observation = await this.options.apply!(reply.commands);
        }
        const final = reply.done || this.agentStop || step >= MAX_AGENT_STEPS;
        this.pushStep(step, reply.message, observation, final && reply.done);
        if (reply.done || this.agentStop) {
          done = true;
          break;
        }
        if (step >= MAX_AGENT_STEPS) {
          this.pushMessage(`Stopped after ${MAX_AGENT_STEPS} steps — the goal is not complete yet. Ask me to continue.`, "bot");
          done = true;
          break;
        }
        // Feed the observation back as the next user turn (new JPEG attaches here).
        this.history.push({ role: "user", text: observationText(step, observation, observation.state) });
      }
      this.setStatus(auto ? "Agent finished" : "Gemini replied");
    } catch (error) {
      // Roll the optimistic user turn back so the history stays [user, model]*.
      this.trimDanglingUser();
      failure = error;
    } finally {
      this.setBusyUi(false);
      this.abort = null;
      if (auto) await this.options.endTransaction?.();
      this.promptEl?.focus();
    }
    if (failure) {
      if (this.agentStop) {
        this.pushMessage("Stopped by user. Applied steps are kept and undo with a single Ctrl+Z.", "bot");
        this.setStatus("Agent stopped");
      } else {
        const message = failure instanceof Error ? failure.message : String(failure);
        const retryable = failure instanceof AiRequestError ? failure.retryable : isRetryableFailure(failure);
        this.pushError(`Gemini request failed: ${message}`, retryable ? this.lastPrompt : undefined);
        this.setStatus("Gemini request failed");
      }
    }
  }
}

/** Backwards-compatible alias used by older callers/tests. */
export function parseReply(text: string): AiReply {
  return parseAgentReply(text);
}
