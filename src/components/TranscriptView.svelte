<script lang="ts">
  import Icon from "./Icon.svelte";
  import { transcriptionParagraphs } from "../lib/editor/content";
  import Feedback from "./Feedback.svelte";
  import ChatGPTButton from "./ChatGPTButton.svelte";
  import { privateCopy as p } from "../lib/private-i18n";
  import { tick, type Snippet } from "svelte";
  import type { Transcript, DocFormat } from "../lib/types";
  import { DEFAULT_FORMAT, FONT_OPTIONS, SIZE_OPTIONS } from "../lib/types";
  import { formatDuration, sanitizeRichHtml } from "../lib/utils";
  import { conversationHtml, defaultSpeakerLabel, escapeHtml, htmlToPlain, normalizeSpeakerText, renameSpeakerHtml, textToHtml } from "../lib/editor/content";
  import { pdfFileName } from "../lib/editor/export";
  import SaveNotice from "./SaveNotice.svelte";
  let saveSequence = $state(0);
  import { getCopy } from "../lib/i18n-store.svelte";
  import { invoke } from "@tauri-apps/api/core";

  let t = $derived(getCopy());

  interface Props {
    mobile?: boolean;
    transcript: Transcript;
    onSave: (
      id: string,
      text: string,
      format?: DocFormat,
      html?: string | null,
      speakerNames?: Record<string, string>,
      title?: string
    ) => void | Promise<void>;
    onDirtyChange: (dirty: boolean, save: () => void | Promise<void>) => void;
    embedded?: boolean;
    pageSurface?: Snippet<[Snippet<[string]>]>;
    surfaceActive?: boolean;
    surfaceScale?: number;
    onSurfaceExtent?: (height: number) => void;
    onSaved?: () => void;
    onFinishEditing?: () => void;
    onSaveOutcome?: (success: boolean, error?: string) => void;
    actions?: Snippet;
    toolbarLeading?: Snippet;
    externalDirty?: boolean;
    externalCanUndo?: boolean;
    externalUndoOrder?: number;
    nextUndoOrder?: () => number;
    onResetExternal?: () => void;
    onUndoExternal?: () => void;
    onExportAction?: (action: () => Promise<void>, busy: boolean) => void;
    privateDocument?: boolean;
    privateReviewed?: boolean;
    privateId?: string | null;
    privateRevision?: number | null;
    onConfirmReview?: () => Promise<void>;
    onValidateExport?: (text: string, title?: string) => Promise<void>;
  }

  let { mobile = false, transcript, onSave, onDirtyChange, privateDocument = false, privateReviewed = false, privateId = null, privateRevision = null, onConfirmReview, onValidateExport, embedded = false, pageSurface, surfaceActive = true, surfaceScale = 1, onSurfaceExtent, onSaved, onFinishEditing, onSaveOutcome, actions, toolbarLeading, onExportAction, externalDirty = false, externalCanUndo = false, externalUndoOrder = -1, nextUndoOrder, onResetExternal, onUndoExternal }: Props = $props();
  let showAudioFormat = $state(false);
  let draftTitle = $state("");
  let approvedSnapshot = $state("");
  const audioMobile = $derived(mobile && !privateDocument);
  async function approveAudio() {
    await saveCorrection();
    await tick();
    if (!dirty) {
      approvedSnapshot = reviewSnapshot;
      editorEl?.blur();
    }
  }
  let exporting = $state(false);
  $effect(() => { onExportAction?.(exportAsPDF, exporting); });
  let statusMessage = $state("");
  let statusKind = $state<"error" | "status">("error");
  let correctedText = $state("");
  let savedCorrection = $state(false);
  let copied = $state(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  // Snapshot de HTML para Deshacer (recuerda un par de pasos) y Reset a la
  // transcripción original tal como vino de la grabación.
  const UNDO_DEPTH = 3;
  let history = $state<{ html: string; order: number }[]>([]);
  let localUndoOrder = 0;
  let speakerNames = $state<Record<string, string>>({});
  // Snapshot estructural: el HTML completo se compara por igualdad de cadena
  // (barato) y solo fuente/tamaño/alineación y nombres se serializan (pequeños).
  type Snapshot = { html: string; format: string; names: string };
  function editorSnapshot(html: string, format: DocFormat, names: Record<string, string>): Snapshot {
    return { html, format: JSON.stringify(format), names: JSON.stringify(names) };
  }
  function snapshotAt(html: string, format: DocFormat, names: Record<string, string>, saved: Snapshot): boolean {
    return (
      html !== saved.html ||
      JSON.stringify(format) !== saved.format ||
      JSON.stringify(names) !== saved.names
    );
  }
  let savedSnapshot = $state<Snapshot | null>(null);
  let resetSnapshot = $state<Snapshot | null>(null);
  let resetTranscriptId: string | null = null;
  const speakerIds = $derived(
    [...new Set(transcript.segments.flatMap((segment) => segment.speaker == null ? [] : [segment.speaker]))]
      .sort((a, b) => a - b)
  );
  const hasSpeakers = $derived(speakerIds.length > 0);
  let canUndo = $derived(history.length > 0 || externalCanUndo);
  /** Formato de DOCUMENTO (fuente/tamaño/alineación generales) → PDF y vista base. */
  let docFormat = $state<DocFormat>(DEFAULT_FORMAT);

  // --- Editor ricotexto: B/I/U/color actúan sobre la selección ---
  let editorEl = $state<HTMLDivElement | null>(null);
  let prevEditorEl: HTMLDivElement | null = null;
  let rich = $state("");
  const reviewSnapshot = $derived(JSON.stringify([draftTitle, rich, docFormat, speakerNames]));
  const audioReviewed = $derived(approvedSnapshot === reviewSnapshot);

  let canReset = $derived(externalDirty || (resetSnapshot !== null && snapshotAt(rich, docFormat, speakerNames, resetSnapshot)));
  let loading = $state(true);
  let selBold = $state(false);
  let selItalic = $state(false);
  let selUnderline = $state(false);
  let selColor = $state("");
  let selFont = $state("");
  let selSize = $state<number | null>(null);
  const displayFont = $derived(selFont || docFormat.font);
  const displaySize = $derived(selSize ?? docFormat.size);
  function readSelectionStyle() {
    const node = window.getSelection()?.anchorNode;
    let element = node?.nodeType === Node.ELEMENT_NODE ? node as Element : node?.parentElement;
    if (node === editorEl && editorEl?.childNodes.length) {
      const offset = window.getSelection()?.anchorOffset ?? 0;
      const child = editorEl.childNodes[Math.max(0, Math.min(offset ? offset - 1 : 0, editorEl.childNodes.length - 1))];
      element = child.nodeType === Node.ELEMENT_NODE ? child as Element : child.parentElement;
      while (element?.lastElementChild) element = element.lastElementChild;
    }
    if (!element || !editorEl?.contains(element)) return;
    const style = getComputedStyle(element);
    const family = style.fontFamily.split(",")[0].trim().replace(/^["']|["']$/g, "");
    selFont = FONT_OPTIONS.find(f => f.id.toLowerCase() === family.toLowerCase() || f.label.toLowerCase() === family.toLowerCase() || f.css.split(",")[0].trim().replace(/["']/g, "").toLowerCase() === family.toLowerCase())?.id ?? family;
    selSize = parseFloat(style.fontSize) || null;
    selColor = style.color;
  }
  let lastRange: Range | null = null;

  // --- Regla de márgenes/sangrías (aplicada al párrafo / zona seleccionada) ---
  let rulerRef = $state<HTMLDivElement | null>(null);
  let privateRulerStyle = $state("");
  $effect(() => {
    if (!privateDocument || !editorEl || !rulerRef) return;
    const editor = editorEl;
    const ruler = rulerRef;
    const scale = surfaceScale;
    let frame = 0;
    function alignRuler() {
      const paper = editor.getBoundingClientRect();
      const container = ruler.parentElement!;
      const css = getComputedStyle(editor);
      const left = parseFloat(css.paddingLeft);
      const right = parseFloat(css.paddingRight);
      privateRulerStyle = `width:${paper.width - (left + right) * scale}px; margin-left:${paper.left + left * scale - container.getBoundingClientRect().left - container.clientLeft}px; margin-right:0;`;
    }
    // Layout writes during ResizeObserver delivery can resize its ancestors
    // and trigger WebKit's undelivered-notifications error. Coalesce them in
    // the next frame, and cancel work when this editor is replaced.
    function scheduleRuler() {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; alignRuler(); });
    }
    const observer = new ResizeObserver(scheduleRuler);
    observer.observe(editor);
    observer.observe(editor.parentElement!);
    scheduleRuler();
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  });
  let curPL = $state(0);
  let curTI = $state(0);
  let curPR = $state(0);
  const RULER_LABELS = [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20];

  // Al cambiar de transcripción, se restaura el estado guardado (o el original).
  // OJO: NO debe leer `correctedText` ni `rich` (serían dependencias implícitas
  // que re-ejecutarían este efecto en cada tecleo, revirtiendo la edición).
  $effect(() => {
    if (pageSurface) statusMessage = "";
    draftTitle = transcript.title;
    const names = { ...(transcript.speakerNames ?? {}) };
    const savedHtml = transcript.correctedHtml ?? null;
    const saved = transcript.corrected !== null && transcript.corrected !== undefined;
    const base = saved ? transcript.corrected! : normalizeSpeakerText(transcript.text, transcript.segments, names);
    const format = transcript.format ?? DEFAULT_FORMAT;
    const sourceHtml = sanitizeRichHtml(savedHtml || textToHtml(audioMobile && !saved ? transcriptionParagraphs(base) : base));
    const initialRich = conversationHtml(sourceHtml, names, hasSpeakers);
    speakerNames = names;
    correctedText = htmlToPlain(initialRich);
    savedCorrection = saved && initialRich === sourceHtml;
    docFormat = format;
    rich = initialRich;
    if (resetTranscriptId !== transcript.id) {
      resetTranscriptId = transcript.id;
      resetSnapshot = editorSnapshot(initialRich, format, names);
    }
    savedSnapshot = editorSnapshot(saved ? sourceHtml : initialRich, format, names);
    history = [];
    loading = true;
  });

  const dirty = $derived((audioMobile && draftTitle !== transcript.title) || externalDirty || (savedSnapshot !== null && snapshotAt(rich, docFormat, speakerNames, savedSnapshot)));
  $effect(() => {
    onDirtyChange(pageSurface && !surfaceActive ? false : dirty, saveCorrection);
  });

  // Escribe el contenido en el editor cuando se monta o cambia la transcripción,
  // y lo deja editable/focalizado. No re-escribe mientras el usuario escribe.
  $effect(() => {
    if (editorEl && (editorEl !== prevEditorEl || loading)) {
      editorEl.innerHTML = rich;
      editorEl.contentEditable = "true";
      loading = false;
      refreshSelState();
      refreshIndents();
      editorEl.focus();
      const range = document.createRange();
      range.selectNodeContents(editorEl);
      range.collapse(false);
      const s = window.getSelection();
      if (s) {
        s.removeAllRanges();
        s.addRange(range);
      }
      readSelectionStyle();
    }
    prevEditorEl = editorEl;
  });

  const fontCss = $derived(
    FONT_OPTIONS.find((f) => f.id === docFormat.font)?.css ?? JSON.stringify(docFormat.font)
  );

  const editorStyle = $derived(
    `font-family: ${fontCss}; font-size: ${docFormat.size}px; text-align: ${docFormat.align};` +
      ` user-select: text; -webkit-user-select: text; -webkit-user-modify: read-write;`
  );

  // Observe wrapping as well as typing and formatting. A bounded page editor
  // scrolls its draft instead of drawing text over neighbouring paragraphs.
  // One effect owns the extent: state changes (`rich`, `docFormat`, scales) and
  // real geometry (ResizeObserver) share a single rAF slot, so a burst of
  // keystrokes coalesces into one layout read per frame instead of one per
  // keystroke.
  function reportSurfaceExtent() {
    if (pageSurface && editorEl && surfaceActive) onSurfaceExtent?.(editorEl.scrollHeight);
  }
  $effect(() => {
    if (!pageSurface || !editorEl) return;
    let frame = 0;
    function scheduleExtent() {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; reportSurfaceExtent(); });
    }
    rich; docFormat; surfaceScale; surfaceActive;
    scheduleExtent();
    const observer = new ResizeObserver(scheduleExtent);
    observer.observe(editorEl);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  });

  const displayColor = $derived(toHex(selColor));

  // Cambia el formato de DOCUMENTO (fuente/tamaño/alineación) y re-habilita Guardar.
  function setDocFormat(patch: Partial<DocFormat>) {
    docFormat = { ...docFormat, ...patch };
    if (savedCorrection) savedCorrection = false;
  }

  function toHex(v: string): string {
    const m = v && v.match(/^rgb\(\s*(\d+),\s*(\d+),\s*(\d+)\s*\)$/);
    if (m) {
      return (
        "#" +
        [1, 2, 3].map((i) => (+m[i]).toString(16).padStart(2, "0")).join("")
      );
    }
    if (v && /^#[0-9a-fA-F]{6}$/.test(v)) return v;
    return "#202020";
  }

  function onEditorInteract() {
    if (editorEl) editorEl.contentEditable = "true";
    const sel = window.getSelection();
    if (editorEl && sel && sel.rangeCount > 0 && editorEl.contains(sel.anchorNode)) {
      lastRange = sel.getRangeAt(0).cloneRange();
      selBold = document.queryCommandState("bold");
      selItalic = document.queryCommandState("italic");
      selUnderline = document.queryCommandState("underline");
      selColor = String(document.queryCommandValue("foreColor") ?? "");
    } else {
      selBold = selItalic = selUnderline = false;
      selColor = "";
    }
    readSelectionStyle();
    refreshIndents();
  }

  function refreshSelState() {
    const sel = window.getSelection();
    if (editorEl && sel && sel.rangeCount > 0 && editorEl.contains(sel.anchorNode)) {
      selBold = document.queryCommandState("bold");
      selItalic = document.queryCommandState("italic");
      selUnderline = document.queryCommandState("underline");
      readSelectionStyle();
    }
  }

  function remember(prev: string) {
    history.push({ html: prev, order: nextUndoOrder?.() ?? ++localUndoOrder });
    if (history.length > UNDO_DEPTH) history.shift();
  }

  function syncFromEditor() {
    if (editorEl) {
      editorEl.contentEditable = "true";
      const current = editorEl.innerHTML;
      const next = sanitizeRichHtml(current);
      if (next !== current) {
        // Sanitizing reconstructs DOM nodes. Preserve the selected text so the
        // next toolbar action still affects the same words.
        const selection = window.getSelection();
        const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
        let offsets: [number, number] | null = null;
        if (range && editorEl.contains(range.commonAncestorContainer)) {
          const prefix = range.cloneRange(); prefix.selectNodeContents(editorEl); prefix.setEnd(range.startContainer, range.startOffset);
          offsets = [prefix.toString().length, prefix.toString().length + range.toString().length];
        }
        editorEl.innerHTML = next;
        if (offsets && selection) {
          const restored = document.createRange();
          const walker = document.createTreeWalker(editorEl, NodeFilter.SHOW_TEXT);
          let offset = 0, startSet = false, endSet = false;
          while (walker.nextNode()) {
            const node = walker.currentNode, end = offset + (node.textContent?.length ?? 0);
            if (!startSet && offsets[0] <= end) { restored.setStart(node, Math.max(0, offsets[0] - offset)); startSet = true; }
            if (!endSet && offsets[1] <= end) { restored.setEnd(node, Math.max(0, offsets[1] - offset)); endSet = true; break; }
            offset = end;
          }
          if (startSet && endSet) { selection.removeAllRanges(); selection.addRange(restored); lastRange = restored.cloneRange(); }
        }
      }
      const prev = rich;
      rich = next;
      if (rich !== prev) remember(prev);
    }
    if (savedCorrection) savedCorrection = false;
  }

  function onPaste(event: ClipboardEvent) {
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    const html = clipboard.getData("text/html");
    const text = clipboard.getData("text/plain");
    if (!html && !text) return;
    event.preventDefault();
    const content = html
      ? sanitizeRichHtml(html)
      : text.split(/\r?\n/).map((line) => escapeHtml(line)).join("<br>");
    document.execCommand("insertHTML", false, content);
    syncFromEditor();
  }

  function applyFormat(cmd: string, value?: string) {
    if (!editorEl) return;
    editorEl.contentEditable = "true";
    // Captura la selección actual del editor (antes de tocar el foco) para no
    // aplicar el comando a todo el documento.
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && editorEl.contains(sel.anchorNode)) {
      lastRange = sel.getRangeAt(0).cloneRange();
    }
    editorEl.focus();
    if (lastRange) {
      const s = window.getSelection();
      if (s) {
        s.removeAllRanges();
        s.addRange(lastRange.cloneRange());
      }
    }
    document.execCommand("styleWithCSS", false, "true");
    if (cmd === "fontSize" && value) {
      const selection = window.getSelection();
      if (selection?.rangeCount) {
        const range = selection.getRangeAt(0);
        if (range.collapsed) range.selectNodeContents(editorEl);
        const content = range.extractContents();
        for (const element of content.querySelectorAll<HTMLElement>("*")) {
          element.removeAttribute("size"); element.style.removeProperty("font-size");
        }
        const span = document.createElement("span"); span.style.fontSize = `${Number(value)}px`; span.append(content);
        range.insertNode(span); range.selectNodeContents(span);
        selection.removeAllRanges(); selection.addRange(range); lastRange = range.cloneRange();
      }
    } else document.execCommand(cmd, false, value);
    syncFromEditor();
    refreshSelState();
  }

  function hasSelection(): boolean {
    const sel = window.getSelection();
    return !!(
      editorEl &&
      sel &&
      sel.rangeCount > 0 &&
      !sel.isCollapsed &&
      editorEl.contains(sel.anchorNode)
    );
  }

  // El toolbox debe actuar sobre la selección hecha en el editor, incluso si al
  // abrir un dropdown (fuente/tamaño) el navegador colapsa la selección viva:
  // usa la captura previa (`lastRange`) hecha al interactuar en el editor.
  function inEditorSelection(): boolean {
    return (
      hasSelection() ||
      !!(
        lastRange &&
        editorEl &&
        editorEl.contains(lastRange.commonAncestorContainer)
      )
    );
  }

  // Si el clic va fuera del editor y de sus toolbars, la selección previa deja
  // de aplicarse (evita aplicar formato a una selección antigua).
  function onGlobalPointerDown(e: Event) {
    const t = e.target as Node;
    if (editorEl && editorEl.contains(t)) return;
    if (t instanceof Element && t.closest(".editor-toolbar")) return;
    if (t instanceof Element && t.closest(".ruler")) return;
    lastRange = null;
  }

  // --- Regla de márgenes/sangrías ---
  function currentBlock(): HTMLElement | null {
    if (!editorEl) return null;
    const sel = window.getSelection();
    let el: HTMLElement | null = null;
    if (sel && sel.anchorNode) {
      const n = sel.anchorNode;
      el = n.nodeType === Node.ELEMENT_NODE ? (n as HTMLElement) : (n.parentElement as HTMLElement);
      while (el && el.parentElement !== editorEl) el = el.parentElement;
      if (!el || el.parentElement !== editorEl) el = null;
    }
    return el ?? (editorEl.firstElementChild as HTMLElement | null);
  }

  function affectedBlocks(): HTMLElement[] {
    if (!editorEl) return [];
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return [];
    const range = sel.getRangeAt(0);
    const blocks: HTMLElement[] = [];
    for (const child of Array.from(editorEl.children)) {
      const el = child as HTMLElement;
      if (range.intersectsNode(el)) blocks.push(el);
    }
    return blocks;
  }

  function readIndents(el: HTMLElement): { pl: number; ti: number; pr: number } {
    return {
      pl: parseFloat(el.style.paddingLeft) || 0,
      ti: parseFloat(el.style.textIndent) || 0,
      pr: parseFloat(el.style.paddingRight) || 0,
    };
  }

  function refreshIndents() {
    const b = affectedBlocks()[0] ?? currentBlock();
    if (b) {
      const i = readIndents(b);
      curPL = i.pl;
      curTI = i.ti;
      curPR = i.pr;
    } else {
      curPL = 0;
      curTI = 0;
      curPR = 0;
    }
  }

  function setBlockIndent(b: HTMLElement, pl: number, ti: number, pr: number) {
    const width = (rulerRef?.clientWidth ?? 660) / surfaceScale;
    pl = Math.max(0, Math.min(width - 40, pl));
    pr = Math.max(0, Math.min(width - pl - 40, pr));
    ti = Math.max(-pl, Math.min(width - pl - pr - 20, ti));
    b.style.paddingLeft = pl > 0 ? `${pl}px` : "";
    b.style.textIndent = ti !== 0 ? `${ti}px` : "";
    b.style.paddingRight = pr > 0 ? `${pr}px` : "";
  }

  function nudge(kind: "left" | "first" | "right", dir: 1 | -1) {
    const b = currentBlock();
    if (!b || !surfaceActive) return;
    const i = readIndents(b);
    let pl = i.pl;
    let ti = i.ti;
    let pr = i.pr;
    if (kind === "left") pl = Math.max(0, pl + dir * 5);
    else if (kind === "first") ti += dir * 5;
    else pr = Math.max(0, pr + dir * 5);
    setBlockIndent(b, pl, ti, pr);
    refreshIndents();
    syncFromEditor();
  }

  function dragRuler(kind: "left" | "first" | "right", e: PointerEvent) {
    e.preventDefault();
    const r = rulerRef;
    if (!r || !surfaceActive) return;
    if (savedCorrection) savedCorrection = false;
    const rect = r.getBoundingClientRect();
    const blocks = affectedBlocks();
    const list = blocks.length ? blocks : (currentBlock() ? [currentBlock()!] : []);
    if (list.length === 0) return;
    const start = readIndents(list[0]);
    const max = rect.width / surfaceScale;
    // Durante el arrastre solo se escriben estilos en el bloque: sincronizar
    // (saneado + reconstrucción + historial) por cada movimiento cuesta el
    // documento entero 60 veces por segundo en documentos largos. El estado
    // (`rich`, historial, snapshot) se sella una sola vez al soltar.
    function move(ev: PointerEvent) {
      const pos = Math.round(Math.max(0, Math.min(max, (ev.clientX - rect.left) / surfaceScale)));
      let pl = start.pl;
      let ti = start.ti;
      let pr = start.pr;
      if (kind === "left") pl = pos;
      else if (kind === "first") ti = pos - start.pl;
      else if (kind === "right") pr = Math.round(Math.max(0, max - pos));
      pl = Math.max(0, Math.min(max, pl));
      ti = Math.max(-max, Math.min(max, ti));
      pr = Math.max(0, Math.min(max, pr));
      for (const b of list) {
        setBlockIndent(b, pl, ti, pr);
      }
      refreshIndents();
    }
    function release() {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", release);
      document.removeEventListener("pointercancel", release);
      syncFromEditor();
    }
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", release);
    document.addEventListener("pointercancel", release);
  }

  // --- PDF ---
  async function exportAsPDF() {
    if (exporting || (audioMobile && !audioReviewed)) return;
    exporting = true;
    statusMessage = "";
    const exportHtml = sanitizeRichHtml(rich);
    const exportText = htmlToPlain(exportHtml);
    const exportFormat = { ...docFormat };
    try {
      if (privateDocument) {
        // El escritor vuelve a validar en Rust contra la sesión revisada, así
        // que solo puede exportarse exactamente el texto ya revisado.
        if (!privateId) throw new Error(p("No se pudo identificar la sesión privada revisada."));
        if (dirty) {
          await saveCorrection();
          await tick();
          if (dirty) throw new Error(statusMessage || p("No se pudieron guardar los cambios."));
        }
        if (!onValidateExport) throw new Error(p("No se pudo validar el documento privado."));
        if (!privateReviewed) {
          if (!onConfirmReview) throw new Error(p("No se pudo validar el documento privado."));
          await onConfirmReview();
          await tick();
        }
        await onValidateExport(exportText, transcript.title);
      }
      const exportTitle = privateDocument ? p(transcript.title) : audioMobile ? draftTitle.trim() || transcript.title : transcript.title;
      const mobile = await invoke<string>("app_platform").catch(() => "unknown") === "android";
      const path = await invoke<string | null>(mobile ? "prepare_share_export" : "choose_pdf_destination", {
        defaultName: pdfFileName(exportTitle),
      });
      if (!path) return;
      const saved = await invoke<string>("generate_pdf", {
        title: exportTitle,
        segments: transcript.segments,
        language: transcript.language,
        model: transcript.model,
        duration: transcript.duration,
        destPath: path,
        text: exportText,
        html: exportHtml,
        speakerNames,
        font: exportFormat.font,
        size: exportFormat.size,
        align: exportFormat.align,
        private: privateDocument && privateId ? { id: privateId, revision: privateRevision ?? 0 } : null,
      });
      if (mobile) await invoke("share_export", { path: saved });
      statusKind = "status";
      statusMessage = t.pdfSaved(saved);
    } catch (e: any) {
      statusKind = "error"; statusMessage = String(e);
    } finally {
      exporting = false;
    }
  }

  async function saveCorrection() {
    if (savedCorrection && !dirty) { onSaveOutcome?.(true); return; }
    statusMessage = "";
    const safeHtml = sanitizeRichHtml(rich);
    rich = safeHtml;
    correctedText = htmlToPlain(safeHtml);
    try { await onSave(transcript.id, correctedText, docFormat, safeHtml, speakerNames, audioMobile ? draftTitle.trim() || transcript.title : undefined); }
    catch (e) { statusKind = "error"; statusMessage = String(e); onSaveOutcome?.(false, statusMessage); return; }
    savedSnapshot = editorSnapshot(safeHtml, docFormat, speakerNames);
    savedCorrection = true;
    saveSequence++;
    onSaveOutcome?.(true);
    onSaved?.();
  }

  // Renombra un hablante y reescribe los prefijos del editor en el acto,
  // conservando el formato rico y el resto de la transcripción.
  function updateSpeakerName(speaker: number, value: string) {
    const previousNames = speakerNames;
    const nextNames = { ...speakerNames };
    const trimmed = value.trim();
    if (trimmed) nextNames[String(speaker)] = trimmed;
    else delete nextNames[String(speaker)];
    speakerNames = nextNames;
    const rebuilt = sanitizeRichHtml(
      renameSpeakerHtml(rich, nextNames, previousNames)
    );
    rich = rebuilt;
    correctedText = htmlToPlain(rebuilt);
    history = [];
    savedCorrection = false;
    loading = true;
  }

  function copyToClipboard() {
    // La copia refleja el editor actual, no el último estado guardado.
    navigator.clipboard.writeText(htmlToPlain(sanitizeRichHtml(rich))).catch(() => {});
    copied = true;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => (copied = false), 1200);
  }

  // Deshace el último paso del editor (restaura el snapshot previo guardado).
  function undo() {
    if (externalCanUndo && externalUndoOrder > (history[history.length - 1]?.order ?? -1)) { onUndoExternal?.(); return; }
    const prev = history.pop();
    if (prev === undefined) { onUndoExternal?.(); return; }
    rich = prev.html;
    correctedText = htmlToPlain(prev.html);
    savedCorrection = false;
    loading = true;
    requestAnimationFrame(() => editorEl?.focus());
  }

  // Ctrl/Cmd+Z = Deshacer del editor (hueco nativo del contenteditable).
  function onUndoKeydown(e: KeyboardEvent) {
    if (!surfaceActive || !editorEl?.contains(document.activeElement)) return;
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z") {
      e.preventDefault();
      undo();
    }
  }

  // Vuelve el editor al texto original tal como salió de la transcripción,
  // descartando correcciones y pasos del historial.
  function resetToOriginal() {
    onResetExternal?.();
    const original = normalizeSpeakerText(transcript.text, transcript.segments, speakerNames);
    rich = embedded ? sanitizeRichHtml(transcript.correctedHtml || textToHtml(original)) : conversationHtml(textToHtml(original), speakerNames, hasSpeakers);
    if (embedded) docFormat = transcript.format ?? DEFAULT_FORMAT;
    correctedText = htmlToPlain(rich);
    resetSnapshot = editorSnapshot(rich, docFormat, speakerNames);
    savedCorrection = false;
    history = [];
    loading = true;
    requestAnimationFrame(() => editorEl?.focus());
  }
</script>

<svelte:window onpointerdown={onGlobalPointerDown} onkeydown={onUndoKeydown} />

<section class={["viewer", audioMobile && "audio-mobile", privateDocument && "private-document", "embedded", !!pageSurface && "page-editor"]}>
  {#if !embedded}<SaveNotice sequence={saveSequence} />{/if}
  {#if !embedded && !privateDocument}<div class="viewer-head">
    {#if !pageSurface}<div class="head-copy">
      {#if audioMobile}<label class="audio-title">{t.langLabel === "ES" ? "Título" : "Title"}<input aria-label={t.langLabel === "ES" ? "Título de la transcripción" : "Transcript title"} bind:value={draftTitle} maxlength="160" /></label>{:else}<strong>{privateDocument ? p(transcript.title) : transcript.title}</strong>{/if}
      <span>{privateDocument ? p("Documento privado · solo en memoria") : t.meta(formatDuration(transcript.duration), transcript.language, transcript.model)}</span>
    </div>{/if}

  </div>{/if}

  <Feedback className="editor-feedback" message={statusMessage ? p(statusMessage) : ""} kind={statusKind} onDismiss={() => statusMessage = ""} />

  {#if hasSpeakers}
    <div class="speaker-panel">
      <span class="speaker-panel-label">{t.speakers}</span>
      <div class="speaker-fields">
        {#each speakerIds as speaker (speaker)}
          <label class="speaker-field">
            <span class="speaker-field-id">{defaultSpeakerLabel(speaker)}</span>
            <input
              type="text"
              value={speakerNames[String(speaker)] ?? ""}
              placeholder={t.speakerNamePlaceholder}
              onchange={(e) => updateSpeakerName(speaker, e.currentTarget.value)}
            />
          </label>
        {/each}
      </div>
    </div>
  {/if}

  {#if !pageSurface || surfaceActive}
  <div class="editor-tools">
  <div class="editor-toolbar" aria-label={t.alignLabel}>
    {#if audioMobile}<button class="head-btn audio-format-toggle" onclick={() => showAudioFormat = !showAudioFormat} aria-expanded={showAudioFormat}><Icon name="edit" /><span>{t.langLabel === "ES" ? "Formato" : "Format"}</span></button>{/if}
    {#if !audioMobile || showAudioFormat}
    <div class="font-zoom-controls">
    <fieldset class="format-controls font-controls" disabled={!surfaceActive}>
      <label class="tb-field" title={t.fontLabel}>
      {#if audioMobile}<span class="audio-field-label"><Icon name="document" size={18} />{t.fontLabel}</span>{/if}
        <select
          class="tb-font"
          value={displayFont}
          onchange={(e) => {
            const v = (e.currentTarget as HTMLSelectElement).value;
            if (inEditorSelection()) applyFormat("fontName", v);
            else setDocFormat({ font: v });
          }}
          aria-label={t.fontLabel}
        >
          {#if !FONT_OPTIONS.some(f => f.id === displayFont)}<option value={displayFont}>{displayFont}</option>{/if}
          {#each FONT_OPTIONS as f}
            <option value={f.id}>{f.label}</option>
          {/each}
        </select>
      </label>
      <label class="tb-field" title={t.sizeLabel}>
      {#if audioMobile}<span class="audio-field-label"><Icon name="edit" size={18} />{t.sizeLabel}</span>{/if}
        <select
          class="tb-size"
          value={displaySize}
          onchange={(e) => {
            const v = Number((e.currentTarget as HTMLSelectElement).value);
            if (inEditorSelection()) applyFormat("fontSize", String(v));
            else setDocFormat({ size: v });
          }}
          aria-label={t.sizeLabel}
        >
          {#if !SIZE_OPTIONS.includes(displaySize)}<option value={displaySize}>{displaySize}</option>{/if}
          {#each SIZE_OPTIONS as s}
            <option value={s}>{s}</option>
          {/each}
        </select>
      </label>
    </fieldset>
    {#if toolbarLeading}{@render toolbarLeading()}{/if}
    </div>
    <fieldset class="format-controls style-controls" disabled={!surfaceActive}>
      <span class="tb-sep"></span>
      <div class="tb-styles" role="group" aria-label={t.boldLabel}>
        <button class={["tb-btn", selBold && "active"]} title={t.boldLabel} aria-label={t.boldLabel} onmousedown={(e) => e.preventDefault()} onclick={() => applyFormat("bold")}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6 4h5a3 3 0 0 1 0 6H6zM6 10h6a3 3 0 0 1 0 6H6z"></path></svg>{#if audioMobile}<span>{t.boldLabel}</span>{/if}
        </button>
        <button class={["tb-btn", selItalic && "active"]} title={t.italicLabel} aria-label={t.italicLabel} onmousedown={(e) => e.preventDefault()} onclick={() => applyFormat("italic")}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M9 4l2 12M12.5 4H7M13 16h-5.5"></path></svg>{#if audioMobile}<span>{t.italicLabel}</span>{/if}
        </button>
        <button class={["tb-btn", selUnderline && "active"]} title={t.underlineLabel} aria-label={t.underlineLabel} onmousedown={(e) => e.preventDefault()} onclick={() => applyFormat("underline")}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6 4v6a4 4 0 0 0 8 0V4"></path><path d="M5 16.5h10"></path></svg>{#if audioMobile}<span>{t.underlineLabel}</span>{/if}
        </button>
      </div>
      <div class="tb-color" role="group" aria-label={t.textColor}>
        {#if audioMobile}<span class="audio-field-label"><Icon name="edit" size={18} />{t.textColor}</span>{/if}
        <input
          type="color"
          class="tb-color-input"
          value={displayColor}
          onchange={(e) => applyFormat("foreColor", (e.currentTarget as HTMLInputElement).value)}
          aria-label={t.textColor}
          title={t.textColor}
        />
      </div>
      <span class="tb-sep"></span>
      <div class="tb-align" role="group" aria-label={t.alignLabel}>
        <button class={["tb-btn", docFormat.align === "left" && "active"]} title={t.alignLeft} aria-label={t.alignLeft} onclick={() => { if (inEditorSelection()) applyFormat("justifyLeft"); else setDocFormat({ align: "left" }); }}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3.5 5h13M3.5 10h8M3.5 15h13"></path></svg>{#if audioMobile}<span>{t.alignLeft}</span>{/if}
        </button>
        <button class={["tb-btn", docFormat.align === "center" && "active"]} title={t.alignCenter} aria-label={t.alignCenter} onclick={() => { if (inEditorSelection()) applyFormat("justifyCenter"); else setDocFormat({ align: "center" }); }}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3.5 5h13M6 10h8M3.5 15h13"></path></svg>{#if audioMobile}<span>{t.alignCenter}</span>{/if}
        </button>
        <button class={["tb-btn", docFormat.align === "right" && "active"]} title={t.alignRight} aria-label={t.alignRight} onclick={() => { if (inEditorSelection()) applyFormat("justifyRight"); else setDocFormat({ align: "right" }); }}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3.5 5h13M9 10h8M3.5 15h13"></path></svg>{#if audioMobile}<span>{t.alignRight}</span>{/if}
        </button>
      </div>
    </fieldset>
    {/if}
    <div class="toolbar-actions">
    {#if actions}{@render actions()}{:else}
      <div class="head-actions editor-actions">
      <button class="head-btn audio-reset" onclick={resetToOriginal} disabled={!surfaceActive || !canReset} title={t.reset} aria-label={t.reset}>
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <path d="M21 12a9 9 0 1 1-9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"></path>
          <path d="M21 3v5h-5"></path>
        </svg>
        <span class="history-action-label">{t.reset}</span>
      </button>
      <button class="head-btn audio-undo" onclick={undo} disabled={!surfaceActive || !canUndo} title={`${t.undo} (Ctrl+Z)`} aria-label={t.undo}>
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"></path>
          <path d="M3 3v5h5"></path>
        </svg>
        <span class="history-action-label">{t.undo}</span>
      </button>
      <button class={["head-btn audio-copy", copied && "copied"]} onclick={copyToClipboard} disabled={!surfaceActive}>{#if audioMobile}<Icon name="document" />{/if}{copied ? t.copied : t.copy}</button>
      <button class={["head-btn save-btn", savedCorrection && !externalDirty && "saved"]} onclick={saveCorrection} disabled={!surfaceActive || (savedCorrection && !dirty)}>
        {#if audioMobile}<Icon name="check" />{/if}
        <span class="save-label">
          <span class="save-label-measure" aria-hidden="true">{t.save}</span>
          <span class="save-label-measure" aria-hidden="true">{t.saved}</span>
          <span>{audioMobile ? (savedCorrection && !dirty ? (t.langLabel === "ES" ? "Guardado" : "Saved") : (t.langLabel === "ES" ? "Guardar" : "Save")) : savedCorrection && !externalDirty ? privateDocument ? p("Guardado") : t.saved : t.save}</span>
        </span>
      </button>
      {#if onFinishEditing && surfaceActive}<button class="head-btn" onclick={onFinishEditing}>{p("Terminar edición")}</button>{/if}
      {#if !embedded && !onExportAction}<button class="head-btn primary audio-export" onclick={() => exportAsPDF()} disabled={exporting || (audioMobile && !audioReviewed)} title={privateDocument ? p("Exportar el documento actual a un PDF local") : t.exportPdf}>
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <path d="M10 13V3"></path>
          <path d="M6 7l4-4 4 4"></path>
          <path d="M4 13v2a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1v-2"></path>
        </svg>
        {exporting ? t.exportingPdf : privateDocument ? p("Exportar PDF") : t.exportPdf}
      </button>{/if}
      {#if !embedded && !onExportAction}<ChatGPTButton disabled={exporting} />{/if}
    </div>
    {/if}
    </div>
    </div>

  <fieldset class="ruler-tools" disabled={!surfaceActive}>
  <div class="ruler" bind:this={rulerRef} style={privateDocument ? privateRulerStyle : undefined}>
      <div class="ruler-ticks"></div>
      <div class="ruler-nums">
        {#each RULER_LABELS as n}
          <span class="ruler-num">{n}</span>
        {/each}
      </div>
      <div class="ruler-marker first" role="button" tabindex={surfaceActive ? 0 : -1} style={`left: ${(curPL + curTI) * surfaceScale}px`} onpointerdown={(e) => dragRuler("first", e)} onkeydown={(e) => { if (e.key === "ArrowLeft") nudge("first", -1); else if (e.key === "ArrowRight") nudge("first", 1); }} title={t.firstLineIndent}></div>
      <div class="ruler-marker left" role="button" tabindex={surfaceActive ? 0 : -1} style={`left: ${curPL * surfaceScale}px`} onpointerdown={(e) => dragRuler("left", e)} onkeydown={(e) => { if (e.key === "ArrowLeft") nudge("left", -1); else if (e.key === "ArrowRight") nudge("left", 1); }} title={t.leftIndent}></div>
      <div class="ruler-marker right" role="button" tabindex={surfaceActive ? 0 : -1} style={`right: ${curPR * surfaceScale}px`} onpointerdown={(e) => dragRuler("right", e)} onkeydown={(e) => { if (e.key === "ArrowLeft") nudge("right", -1); else if (e.key === "ArrowRight") nudge("right", 1); }} title={t.rightIndent}></div>
    </div>

  </fieldset>
  </div>
  {/if}
  {#if audioMobile}
    <div class="audio-review">
      <p>{t.langLabel === "ES" ? "Antes de exportar, revisa y aprueba la transcripción. Edítala si es necesario." : "Before exporting, review and approve the transcription. Edit it if needed."}</p>
      <button class="head-btn primary" onclick={approveAudio} disabled={audioReviewed || !draftTitle.trim()}><Icon name="check" /><span>{audioReviewed ? (t.langLabel === "ES" ? "Revisión aprobada" : "Review approved") : (t.langLabel === "ES" ? "Aprobar revisión" : "Approve review")}</span></button>
    </div>
  {/if}
  <div class="viewer-body">
    {#if pageSurface}{@render pageSurface(richSurface)}{:else}
    {@render richSurface("")}
    {/if}
  </div>
</section>

{#snippet richSurface(positionStyle: string)}
    <div
      class="corrected rich-editor"
      contenteditable="true"
      role="textbox"
      aria-multiline="true"
      spellcheck="false"
      tabindex="0"
      aria-label={t.corrected}
      style={`${editorStyle}${positionStyle}`}
      bind:this={editorEl}
      oninput={syncFromEditor}
      onpaste={onPaste}
      onkeyup={onEditorInteract}
      onmouseup={onEditorInteract}
    ></div>
{/snippet}

<style>
  .audio-title { display:grid; gap:8px; font-size:12px; width:100%; }
  .audio-title input { width:100%; box-sizing:border-box; padding:10px 12px; font:inherit; font-size:20px; border:1px solid var(--line); border-radius:8px; background:transparent; color:inherit; }
  .audio-review { padding:16px 0; display:grid; gap:12px; }
  .audio-review p { margin:0; font-size:13px; line-height:1.6; color:var(--muted); }
  .audio-mobile :global(.rich-editor) { box-sizing:border-box; width:100%; min-width:0; min-height:360px; padding:24px !important; background:white !important; color:#182336 !important; line-height:1.75; border-radius:12px; overflow-wrap:anywhere; }
  .audio-mobile :global(.rich-editor > div + div), .audio-mobile :global(.rich-editor > p + p) { margin-top:12px; }
  .audio-mobile :global(.history-action-label) { display:inline !important; }
  .audio-mobile :global(.editor-actions .head-btn:has(.history-action-label)) { width:auto !important; }
  .audio-mobile :global(.editor-actions) { flex-wrap:wrap; }
  .audio-mobile :global(.tb-styles), .audio-mobile :global(.tb-align), .audio-mobile :global(.style-controls) { flex-wrap:wrap; }
  .audio-mobile :global(.tb-btn) { width:auto; padding:8px; gap:8px; font-size:12px; }
  .audio-mobile .viewer-body { overflow:visible; }
  .audio-mobile { overflow:visible; flex:1 0 auto; }
  .audio-mobile :global(.ruler-tools) { display:none; }

  .viewer {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: var(--surface);
    overflow: hidden;
    user-select: text;
    -webkit-user-select: text;
  }

  .viewer-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--line);
  }
  .head-copy { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
  .head-copy strong { font-family: var(--font-heading); font-size: 17px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .head-copy span { color: var(--muted); font-size: 13px; }
  .head-actions { margin-left:auto; display: flex; align-items: center; justify-content:flex-end; flex-wrap:wrap; gap: 7px; }

  /* Mini toolbar de formato del documento */
  .editor-toolbar {
    flex: none;
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 8px 12px;
    border-bottom: 1px solid var(--line);
    background: var(--surface);
  }
  .font-zoom-controls { display:flex; align-items:center; gap:7px; min-width:0; }
  .tb-field { display: inline-flex; }
  .tb-font,
  .tb-size {
    height: 30px;
    padding: 0 8px;
    border: 1px solid var(--line-dark);
    border-radius: 6px;
    color: var(--text);
    background: var(--surface);
    font-size: 13px;
    font-weight: 500;
    outline: none;
    cursor: pointer;
    white-space: nowrap;
  }
  .tb-font:hover,
  .tb-size:hover { border-color: var(--muted); }
  .tb-font:focus,
  .tb-size:focus { border-color: var(--accent); }
  .tb-sep { width: 1px; height: 20px; background: var(--line-dark); flex: none; }
  .tb-styles,
  .tb-align { display: inline-flex; align-items: center; gap: 3px; }
  .tb-btn {
    width: 30px;
    height: 30px;
    padding: 0;
    display: grid;
    place-items: center;
    border: 1px solid transparent;
    border-radius: 6px;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
  }
  .tb-btn:hover { background: var(--hover); color: var(--text); }
  .tb-btn.active { color: var(--accent); border-color: var(--accent); background: var(--accent-soft); }
  .tb-btn svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }

  .tb-color { display: inline-flex; align-items: center; gap: 3px; }
  .tb-color-input {
    width: 30px;
    height: 30px;
    padding: 2px;
    border: 1px solid var(--line-dark);
    border-radius: 6px;
    background: var(--surface);
    cursor: pointer;
  }
  .tb-color-input::-webkit-color-swatch-wrapper { padding: 2px; }
  .tb-color-input::-webkit-color-swatch { border: none; border-radius: 4px; }

  .head-btn {
    height: 36px;
    padding: 0 14px;
    border: 1px solid var(--line-dark);
    border-radius: 7px;
    color: var(--text);
    background: var(--surface);
    font-size: 13.5px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
  }
  .head-btn:hover { background: var(--hover); }
  .head-btn:disabled { opacity: .6; cursor: default; }
  .head-btn.copied { color: var(--success); border-color: var(--success); }
  .head-btn.saved { color: var(--success); border-color: var(--success); opacity: 1; }
  .save-label { display: inline-grid; }
  .save-label > span { grid-area: 1 / 1; }
  .save-label-measure { visibility: hidden; }
  .head-btn.primary { border-color: var(--button); color: var(--button-text); background: var(--button); }
  .head-btn.primary:hover { border-color: var(--button-hover); background: var(--button-hover); }
  .head-btn.primary:disabled { opacity: .6; cursor: default; }
  .head-btn svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }


  .speaker-panel {
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    padding: 8px 12px;
    border-bottom: 1px solid var(--line);
    background: var(--surface);
  }
  .speaker-panel-label { color: var(--muted); font-size: 13px; white-space: nowrap; }
  .speaker-fields { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .speaker-field { display: inline-flex; align-items: center; gap: 6px; }
  .speaker-field-id { color: var(--muted); font-size: 12.5px; white-space: nowrap; }
  .speaker-field input {
    width: 150px;
    height: 28px;
    padding: 0 8px;
    border: 1px solid var(--line-dark);
    border-radius: 6px;
    color: var(--text);
    background: var(--surface);
    font-size: 13px;
    outline: none;
  }
  .speaker-field input:hover { border-color: var(--muted); }
  .speaker-field input:focus { border-color: var(--accent); }


  .viewer-body { flex: 1; min-height: 0; overflow-y: auto; padding: 10px 14px; user-select: text; }
  .viewer-body::-webkit-scrollbar { width: 8px; }
  .viewer-body::-webkit-scrollbar-thumb { background: var(--line-dark); border-radius: 4px; }

  .corrected {
    min-height: 220px;
    padding: 0;
    border: 0;
    outline: none;
    color: var(--text);
    background: transparent;
    caret-color: var(--accent);
    line-height: 1.65;
    word-break: break-word;
    user-select: text !important;
    -webkit-user-select: text !important;
    -webkit-user-modify: read-write;
    cursor: text;
  }
  .corrected:focus { outline: none; }
  .private-document .viewer-body { background:var(--panel); padding:24px; }
  .private-document .corrected { box-sizing:border-box; width:min(100%,816px); min-height:1056px; margin:0 auto; padding:72px 78px; background:var(--surface); box-shadow:0 3px 18px rgba(55,55,49,.1); }
  @media(max-width:760px) { .private-document .viewer-body { padding:10px; } .private-document .corrected { min-height:70vh; padding:28px 22px; } }

  /* Regla de márgenes/sangrías */
  .ruler {
    flex: none;
    position: relative;
    height: 30px;
    margin: 0 14px;
    border-bottom: 1px solid var(--line);
    user-select: none;
    cursor: default;
  }
  .ruler-ticks {
    position: absolute;
    inset: 0;
    background: repeating-linear-gradient(to right, var(--line-dark) 0 1px, transparent 1px 10px);
    opacity: .55;
  }
  .ruler-nums {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: flex-end;
    padding: 0 0 1px;
  }
  .ruler-num {
    flex: 1;
    text-align: center;
    color: var(--muted);
    font-size: 10px;
    font-variant-numeric: tabular-nums;
    line-height: 1;
  }
  .ruler-marker {
    position: absolute;
    top: 2px;
    width: 0;
    height: 24px;
    border-left: 3px solid currentColor;
    cursor: ew-resize;
    touch-action: none;
    z-index: 2;
  }
  .ruler-marker::before {
    content: "";
    position: absolute;
    top: 0;
    left: -7px;
    border-left: 5px solid transparent;
    border-right: 5px solid transparent;
    border-bottom: 6px solid currentColor;
  }
  .ruler-marker.first { color: #4da3ff; filter: drop-shadow(0 0 1px rgba(77, 163, 255, .45)); }
  .ruler-marker.left { color: var(--accent); }
  .ruler-marker.right { color: var(--muted); }
  .embedded { min-width:0; width:100%; }
  .embedded .viewer-head { flex-wrap:wrap; }
  .embedded .head-actions { flex-wrap:wrap; }
  .embedded .editor-toolbar { flex-wrap:wrap; }
  .embedded .viewer-body { padding:14px; }
  .embedded .corrected { width:100%; min-height:180px; margin:0; padding:12px; box-shadow:none; background:var(--surface); line-height:1.25; }
  .format-controls { display:flex; align-items:center; gap:7px; border:0; padding:0; margin:0; min-width:0; }
  .ruler-tools { border:0; padding:0; margin:0; min-width:0; }
  .ruler-tools:disabled { opacity:.45; }
  .editor-tools { border:0; padding:0; margin:0; min-width:0; flex:none; }
  .editor-tools:disabled .ruler { opacity:.45; }
  .page-editor { border:0; border-radius:0; }
  .page-editor .viewer-head { padding:6px 12px; }
  .editor-actions { flex-wrap:nowrap; }
  .editor-actions .head-btn { padding:5px 8px; font-size:12px; }
  .editor-toolbar { flex-wrap:wrap; }
  .page-editor .editor-toolbar { flex-wrap:nowrap; gap:5px; }
  @media (max-width:1100px) { .page-editor .editor-actions .head-btn { padding:5px; } .page-editor .tb-font { max-width:125px; } }
  .page-editor .viewer-body { scrollbar-gutter:stable; padding:22px; background:var(--panel); overflow:auto; }
  .page-editor .corrected { position:absolute; width:auto; min-height:0; margin:0; padding:0; border:0; border-radius:0; box-shadow:none; line-height:normal; background:transparent; overflow:visible; z-index:4; }
  .page-editor .ruler { overflow:hidden; }
</style>
