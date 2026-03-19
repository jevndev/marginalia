import { App, FileView, Notice, Plugin, PluginSettingTab, Setting, TFile, WorkspaceLeaf, normalizePath } from "obsidian";
import { GlobalWorkerOptions, getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PDFPageProxy } from "pdfjs-dist/types/src/display/api";
import eraserIconSvg from "../eraser.svg";
import highlighterIconSvg from "../highlight.svg";
import penIconSvg from "../pencil.svg";
import redoIconSvg from "../redo.svg";
import clearIconSvg from "../trash.svg";
import undoIconSvg from "../undo.svg";

const PDF_ANNOTATION_VIEW_TYPE = "marginalia-pdf-view";

type DrawTool = "pen" | "highlighter" | "eraser";

interface StrokePoint {
  x: number;
  y: number;
  pressure: number;
}

interface Stroke {
  tool: DrawTool;
  color: string;
  baseSize: number;
  inputMode?: "freehand" | "line";
  points: StrokePoint[];
}

interface AnnotationDocument {
  version: 2;
  sourcePdfPath: string;
  updatedAt: string;
  pages: Record<string, Stroke[]>;
  zoom?: number;
}

interface PageLayer {
  pageNumber: number;
  pageWrap: HTMLDivElement;
  pageStack: HTMLDivElement;
  baseCssWidth: number;
  baseCssHeight: number;
  drawCanvas: HTMLCanvasElement;
  drawCtx: CanvasRenderingContext2D;
}

type HistoryAction =
  | { type: "add-stroke"; pageNumber: number; stroke: Stroke }
  | { type: "clear"; previousPages: Map<number, Stroke[]> };

interface ObsidianHandwritingSettings {
  enableSyntheticEraserKey: boolean;
  syntheticEraserKey: string;
}

const DEFAULT_SETTINGS: ObsidianHandwritingSettings = {
  enableSyntheticEraserKey: false,
  syntheticEraserKey: "F20"
};

class PdfAnnotationView extends FileView {
  private readonly plugin: ObsidianHandwritingPlugin;
  private annotationPath: string | null = null;
  private rootEl!: HTMLDivElement;
  private toolbarEl!: HTMLDivElement;
  private pagesHostEl!: HTMLDivElement;
  private pagesZoomEl!: HTMLDivElement;
  private pageLayers = new Map<number, PageLayer>();
  private strokesByPage = new Map<number, Stroke[]>();
  private undoStack: HistoryAction[] = [];
  private redoStack: HistoryAction[] = [];
  private currentStroke: Stroke | null = null;
  private currentPageNumber: number | null = null;
  private activeTool: DrawTool = "pen";
  private hardwareEraserActive = false;
  private syntheticEraserActive = false;
  private refreshToolButtons: () => void = () => {};
  private refreshHistoryButtons: () => void = () => {};
  private penColor = "#131313";
  private penSize = 2.8;
  private highlighterSize = 12;
  private eraserSize = 18;
  private saveTimeout: number | null = null;
  private renderToken = 0;
  private zoomScale = 1;
  private readonly minZoomScale = 0.5;
  private readonly maxZoomScale = 4;
  private activeTouchPoints = new Map<number, { x: number; y: number }>();
  private panState: { pointerId: number; lastX: number; lastY: number } | null = null;
  private pinchState: { startDistance: number; startZoom: number; contentX: number; contentY: number } | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: ObsidianHandwritingPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.navigation = true;
  }

  getViewType(): string {
    return PDF_ANNOTATION_VIEW_TYPE;
  }

  getDisplayText(): string {
    return this.file?.name ?? "PDF Annotations";
  }

  getIcon(): string {
    return "pen-tool";
  }

  async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass("ohw-view");
    this.rootEl = this.contentEl.createDiv({ cls: "ohw-root" });
    this.toolbarEl = this.rootEl.createDiv({ cls: "ohw-toolbar" });
    this.pagesHostEl = this.rootEl.createDiv({ cls: "ohw-pages-host" });
    this.pagesZoomEl = this.pagesHostEl.createDiv({ cls: "ohw-pages-zoom" });
    this.registerDomEvent(window, "keydown", (event) => {
      const syntheticConfig = this.plugin.getSyntheticEraserConfig();
      if (!syntheticConfig.enabled || !this.matchesSyntheticEraserKeyEvent(event, syntheticConfig.key)) {
        return;
      }
      if (!this.syntheticEraserActive) {
        this.syntheticEraserActive = true;
        this.refreshToolButtons();
      }
    }, true);

    this.registerDomEvent(window, "keyup", (event) => {
      const syntheticConfig = this.plugin.getSyntheticEraserConfig();
      if (!syntheticConfig.enabled || !this.matchesSyntheticEraserKeyEvent(event, syntheticConfig.key)) {
        return;
      }
      if (this.syntheticEraserActive) {
        this.syntheticEraserActive = false;
        this.refreshToolButtons();
      }
    }, true);

    this.registerDomEvent(window, "blur", () => {
      if (this.syntheticEraserActive) {
        this.syntheticEraserActive = false;
        this.refreshToolButtons();
      }
    });

    this.buildToolbar();
    this.setupTouchNavigationHandlers();
    if (this.file) {
      await this.loadFileIntoView(this.file);
    }
  }

  async onClose(): Promise<void> {
    if (this.saveTimeout !== null) {
      window.clearTimeout(this.saveTimeout);
      this.saveTimeout = null;
    }
    await this.saveAnnotations(false);
    this.contentEl.empty();
  }

  async onLoadFile(file: TFile): Promise<void> {
    await this.loadFileIntoView(file);
  }

  async onUnloadFile(): Promise<void> {
    if (this.saveTimeout !== null) {
      window.clearTimeout(this.saveTimeout);
      this.saveTimeout = null;
    }
    await this.saveAnnotations(false);
    this.clearViewState();
  }

  clear(): void {
    this.clearViewState();
  }

  private async loadFileIntoView(file: TFile): Promise<void> {
    this.file = file;
    this.annotationPath = `${file.path}.handwriting.json`;
    this.leaf.setEphemeralState({ file: file.path });
    this.zoomScale = 1;
    this.clearViewState();
    await this.loadAnnotations();
    await this.renderPdfPages();
  }

  private clearViewState(): void {
    this.renderToken += 1;
    this.pageLayers.clear();
    this.strokesByPage.clear();
    this.undoStack = [];
    this.redoStack = [];
    this.currentStroke = null;
    this.currentPageNumber = null;
    this.activeTouchPoints.clear();
    this.panState = null;
    this.pinchState = null;
    this.hardwareEraserActive = false;
    this.syntheticEraserActive = false;
    this.refreshHistoryButtons();
    if (this.pagesZoomEl) {
      this.pagesZoomEl.empty();
    }
  }

  private buildToolbar(): void {
    const toolbar = this.toolbarEl;
    toolbar.empty();

    const penBtn = toolbar.createEl("button", { text: "Pen", cls: "mod-cta" });
    const highlighterBtn = toolbar.createEl("button", { text: "Highlighter" });
    const eraserBtn = toolbar.createEl("button", { text: "Eraser" });
    const undoBtn = toolbar.createEl("button", { text: "Undo" });
    const redoBtn = toolbar.createEl("button", { text: "Redo" });
    const clearBtn = toolbar.createEl("button", { text: "Clear" });

    this.setButtonIcon(penBtn, penIconSvg, "Pen");
    this.setButtonIcon(highlighterBtn, highlighterIconSvg, "Highlighter");
    this.setButtonIcon(eraserBtn, eraserIconSvg, "Eraser");
    this.setButtonIcon(undoBtn, undoIconSvg, "Undo");
    this.setButtonIcon(redoBtn, redoIconSvg, "Redo");
    this.setButtonIcon(clearBtn, clearIconSvg, "Clear");

    const colorInput = toolbar.createEl("input", { type: "color" });
    colorInput.value = this.penColor;
    colorInput.title = "Pen color";

    const sizeInput = toolbar.createEl("input", { type: "range" });
    sizeInput.min = "1";
    sizeInput.max = "24";
    sizeInput.step = "0.2";
    sizeInput.value = String(this.getActiveStrokeBaseSize());

    const setToolButtonState = () => {
      const visibleTool = this.getVisibleTool();
      penBtn.toggleClass("mod-cta", visibleTool === "pen");
      highlighterBtn.toggleClass("mod-cta", visibleTool === "highlighter");
      eraserBtn.toggleClass("mod-cta", visibleTool === "eraser");
    };
    this.refreshToolButtons = setToolButtonState;
    setToolButtonState();

    const refreshHistoryButtons = () => {
      undoBtn.disabled = this.undoStack.length === 0;
      redoBtn.disabled = this.redoStack.length === 0;
    };
    this.refreshHistoryButtons = refreshHistoryButtons;
    refreshHistoryButtons();

    penBtn.addEventListener("click", () => {
      this.activeTool = "pen";
      this.hardwareEraserActive = false;
      sizeInput.value = String(this.getActiveStrokeBaseSize());
      setToolButtonState();
    });

    highlighterBtn.addEventListener("click", () => {
      this.activeTool = "highlighter";
      this.hardwareEraserActive = false;
      sizeInput.value = String(this.getActiveStrokeBaseSize());
      setToolButtonState();
    });

    eraserBtn.addEventListener("click", () => {
      this.activeTool = "eraser";
      this.hardwareEraserActive = false;
      sizeInput.value = String(this.getActiveStrokeBaseSize());
      setToolButtonState();
    });

    undoBtn.addEventListener("click", () => {
      this.undoLastAction();
    });

    redoBtn.addEventListener("click", () => {
      this.redoLastAction();
    });

    clearBtn.addEventListener("click", () => {
      if (!this.hasAnyStrokes()) {
        return;
      }
      this.pushHistoryAction({
        type: "clear",
        previousPages: this.clonePagesMap(this.strokesByPage)
      });
      this.strokesByPage.clear();
      this.renderAllPageStrokes();
      this.scheduleAutosave();
    });

    colorInput.addEventListener("input", () => {
      this.penColor = colorInput.value;
    });

    sizeInput.addEventListener("input", () => {
      this.setActiveStrokeBaseSize(Number(sizeInput.value));
    });

  }

  private setButtonIcon(button: HTMLButtonElement, rawSvg: string, label: string): void {
    button.empty();
    button.addClass("ohw-icon-button");
    button.setAttr("aria-label", label);
    button.setAttr("title", label);

    const normalizedSvg = this.normalizeSvgMarkup(rawSvg);
    if (!normalizedSvg) {
      button.setText(label);
      return;
    }

    button.innerHTML = normalizedSvg;
    const svgEl = button.querySelector("svg");
    if (svgEl) {
      svgEl.addClass("ohw-button-icon");
      svgEl.setAttr("aria-hidden", "true");
      svgEl.setAttr("focusable", "false");
    }
  }

  private normalizeSvgMarkup(rawSvg: string): string {
    const svgStart = rawSvg.indexOf("<svg");
    const svgEnd = rawSvg.lastIndexOf("</svg>");
    if (svgStart === -1 || svgEnd === -1) {
      return "";
    }

    const svgMarkup = rawSvg.slice(svgStart, svgEnd + 6)
      .replace(/fill=\"#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})\"/g, "fill=\"currentColor\"")
      .replace(/\swidth=\"[^\"]*\"/g, "")
      .replace(/\sheight=\"[^\"]*\"/g, "");

    return svgMarkup;
  }

  private async renderPdfPages(): Promise<void> {
    if (!this.file) {
      this.pagesZoomEl.empty();
      this.pagesZoomEl.createDiv({ cls: "ohw-status", text: "Open a PDF to annotate." });
      return;
    }

    const renderId = this.renderToken + 1;
    this.renderToken = renderId;

    this.pageLayers.clear();
    this.pagesZoomEl.empty();
    const statusEl = this.pagesZoomEl.createDiv({ cls: "ohw-status", text: "Rendering PDF pages..." });

    try {
      const binary = await this.app.vault.adapter.readBinary(this.file.path);
      const loadingTask = getDocument({ data: binary });
      const pdf = await loadingTask.promise;
      if (this.renderToken !== renderId) {
        return;
      }

      statusEl.remove();
      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
        const page = await pdf.getPage(pageNumber);
        if (this.renderToken !== renderId) {
          return;
        }
        await this.renderSinglePage(pageNumber, page);
      }
      this.applyZoomToPageLayout();
      this.renderAllPageStrokes();
    } catch (error) {
      console.error(error);
      statusEl.setText("Could not render PDF. See console for details.");
      new Notice("Failed to render PDF pages for annotation.");
    }
  }

  private async renderSinglePage(pageNumber: number, page: PDFPageProxy): Promise<void> {
    const baseViewport = page.getViewport({ scale: 1 });
    const availableCssWidth = Math.max(320, this.pagesHostEl.clientWidth);
    const fitScale = availableCssWidth / Math.max(baseViewport.width, 1);
    const viewport = page.getViewport({ scale: fitScale });
    const deviceScale = window.devicePixelRatio || 1;

    const pageWrap = this.pagesZoomEl.createDiv({ cls: "ohw-page-wrap" });
    pageWrap.createDiv({ cls: "ohw-page-label", text: `Page ${pageNumber}` });

    const pageStack = pageWrap.createDiv({ cls: "ohw-page-stack" });

    const pdfCanvas = pageStack.createEl("canvas", { cls: "ohw-pdf-canvas" });
    pdfCanvas.width = Math.floor(viewport.width * deviceScale);
    pdfCanvas.height = Math.floor(viewport.height * deviceScale);
    pdfCanvas.style.width = "100%";
    pdfCanvas.style.height = "100%";

    const pdfCtx = pdfCanvas.getContext("2d");
    if (!pdfCtx) {
      throw new Error(`Unable to initialize PDF canvas context for page ${pageNumber}.`);
    }
    pdfCtx.setTransform(deviceScale, 0, 0, deviceScale, 0, 0);
    await page.render({ canvas: pdfCanvas, canvasContext: pdfCtx, viewport }).promise;

    const drawCanvas = pageStack.createEl("canvas", { cls: "ohw-draw-canvas" });
    drawCanvas.width = pdfCanvas.width;
    drawCanvas.height = pdfCanvas.height;
    drawCanvas.style.width = "100%";
    drawCanvas.style.height = "100%";

    const drawCtx = drawCanvas.getContext("2d");
    if (!drawCtx) {
      throw new Error(`Unable to initialize annotation canvas context for page ${pageNumber}.`);
    }

    this.pageLayers.set(pageNumber, {
      pageNumber,
      pageWrap,
      pageStack,
      baseCssWidth: viewport.width,
      baseCssHeight: viewport.height,
      drawCanvas,
      drawCtx
    });
    this.setupPointerHandlersForPage(pageNumber, drawCanvas);
  }

  private setupTouchNavigationHandlers(): void {
    this.pagesHostEl.addEventListener("pointerdown", (event) => {
      if (event.pointerType !== "touch") {
        return;
      }

      event.preventDefault();
      this.pagesHostEl.setPointerCapture(event.pointerId);
      this.activeTouchPoints.set(event.pointerId, { x: event.clientX, y: event.clientY });
      this.updateTouchGestureState();
    }, { passive: false });

    this.pagesHostEl.addEventListener("pointermove", (event) => {
      if (event.pointerType !== "touch" || !this.activeTouchPoints.has(event.pointerId)) {
        return;
      }

      event.preventDefault();
      this.activeTouchPoints.set(event.pointerId, { x: event.clientX, y: event.clientY });

      if (this.activeTouchPoints.size >= 2 && this.pinchState) {
        const [a, b] = this.getFirstTwoTouchPoints();
        if (!a || !b) {
          return;
        }

        const currentDistance = this.distanceBetweenPoints(a, b);
        if (currentDistance <= 0) {
          return;
        }

        const center = this.centerBetweenPoints(a, b);
        const nextZoom = this.clampZoomScale(
          this.pinchState.startZoom * (currentDistance / Math.max(this.pinchState.startDistance, 0.0001))
        );
        this.setZoomScale(nextZoom);
        this.pagesHostEl.scrollLeft = this.pinchState.contentX * nextZoom - center.x;
        this.pagesHostEl.scrollTop = this.pinchState.contentY * nextZoom - center.y;
        return;
      }

      if (this.activeTouchPoints.size === 1 && this.panState && this.panState.pointerId === event.pointerId) {
        const dx = event.clientX - this.panState.lastX;
        const dy = event.clientY - this.panState.lastY;
        this.pagesHostEl.scrollLeft -= dx;
        this.pagesHostEl.scrollTop -= dy;
        this.panState.lastX = event.clientX;
        this.panState.lastY = event.clientY;
      }
    }, { passive: false });

    const finishTouchPointer = (event: PointerEvent) => {
      if (event.pointerType !== "touch") {
        return;
      }
      this.activeTouchPoints.delete(event.pointerId);
      this.updateTouchGestureState();
      this.scheduleAutosave();
    };

    this.pagesHostEl.addEventListener("pointerup", finishTouchPointer);
    this.pagesHostEl.addEventListener("pointercancel", finishTouchPointer);
    this.pagesHostEl.addEventListener("lostpointercapture", finishTouchPointer);
  }

  private updateTouchGestureState(): void {
    if (this.activeTouchPoints.size >= 2) {
      const [a, b] = this.getFirstTwoTouchPoints();
      if (!a || !b) {
        return;
      }

      const center = this.centerBetweenPoints(a, b);
      this.panState = null;
      this.pinchState = {
        startDistance: Math.max(this.distanceBetweenPoints(a, b), 0.0001),
        startZoom: this.zoomScale,
        contentX: (this.pagesHostEl.scrollLeft + center.x) / Math.max(this.zoomScale, 0.0001),
        contentY: (this.pagesHostEl.scrollTop + center.y) / Math.max(this.zoomScale, 0.0001)
      };
      return;
    }

    if (this.activeTouchPoints.size === 1) {
      const [pointerId, point] = this.activeTouchPoints.entries().next().value as [number, { x: number; y: number }];
      this.pinchState = null;
      this.panState = {
        pointerId,
        lastX: point.x,
        lastY: point.y
      };
      return;
    }

    this.panState = null;
    this.pinchState = null;
  }

  private getFirstTwoTouchPoints(): [{ x: number; y: number } | null, { x: number; y: number } | null] {
    const values = Array.from(this.activeTouchPoints.values());
    return [values[0] ?? null, values[1] ?? null];
  }

  private distanceBetweenPoints(a: { x: number; y: number }, b: { x: number; y: number }): number {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    return Math.hypot(dx, dy);
  }

  private centerBetweenPoints(a: { x: number; y: number }, b: { x: number; y: number }): { x: number; y: number } {
    const rect = this.pagesHostEl.getBoundingClientRect();
    return {
      x: ((a.x + b.x) / 2) - rect.left,
      y: ((a.y + b.y) / 2) - rect.top
    };
  }

  private clampZoomScale(nextZoom: number): number {
    return Math.max(this.minZoomScale, Math.min(this.maxZoomScale, nextZoom));
  }

  private setZoomScale(nextZoom: number): void {
    const clamped = this.clampZoomScale(nextZoom);
    if (Math.abs(clamped - this.zoomScale) < 0.001) {
      return;
    }
    this.zoomScale = clamped;
    this.applyZoomToPageLayout();
  }

  private applyZoomToPageLayout(): void {
    for (const layer of this.pageLayers.values()) {
      const scaledWidth = layer.baseCssWidth * this.zoomScale;
      const scaledHeight = layer.baseCssHeight * this.zoomScale;
      layer.pageWrap.style.width = `${scaledWidth}px`;
      layer.pageStack.style.width = `${scaledWidth}px`;
      layer.pageStack.style.height = `${scaledHeight}px`;
    }
  }

  private setupPointerHandlersForPage(pageNumber: number, drawCanvas: HTMLCanvasElement): void {
    drawCanvas.addEventListener("contextmenu", (event) => {
      // Some stylus erasers are reported as right-click; keep canvas input uninterrupted.
      event.preventDefault();
    });

    drawCanvas.addEventListener("pointerdown", (event) => {
      if (event.pointerType === "touch") {
        // Allow finger drags to scroll the PDF container.
        return;
      }
      event.preventDefault();
      drawCanvas.setPointerCapture(event.pointerId);
      this.currentPageNumber = pageNumber;
      const strokeTool = this.resolveToolForPointerEvent(event);
      const lineMode = event.ctrlKey && (strokeTool === "pen" || strokeTool === "highlighter");
      const firstPoint = this.eventToPoint(event, drawCanvas);
      this.currentStroke = {
        tool: strokeTool,
        color: this.penColor,
        baseSize: strokeTool === "pen" ? this.penSize : strokeTool === "highlighter" ? this.highlighterSize : this.eraserSize,
        inputMode: lineMode ? "line" : "freehand",
        points: [firstPoint]
      };
    });

    drawCanvas.addEventListener("pointermove", (event) => {
      if (!this.currentStroke || this.currentPageNumber !== pageNumber) {
        return;
      }
      event.preventDefault();
      const nextPoint = this.eventToPoint(event, drawCanvas);
      if (this.currentStroke.inputMode === "line") {
        if (this.currentStroke.points.length === 1) {
          this.currentStroke.points.push(nextPoint);
        } else {
          this.currentStroke.points[1] = nextPoint;
        }
      } else {
        this.currentStroke.points.push(nextPoint);
      }
      this.renderPageStrokes(pageNumber);
      this.drawStroke(drawCanvas, this.pageLayers.get(pageNumber)?.drawCtx, this.currentStroke);
    });

    const finishStroke = () => {
      if (!this.currentStroke || this.currentPageNumber !== pageNumber) {
        return;
      }
      if (this.currentStroke.points.length > 0) {
        const finalizedStroke = this.cloneStroke(this.currentStroke);
        this.getStrokesForPage(pageNumber).push(finalizedStroke);
        this.pushHistoryAction({
          type: "add-stroke",
          pageNumber,
          stroke: this.cloneStroke(finalizedStroke)
        });
      }
      this.currentStroke = null;
      this.currentPageNumber = null;
      if (this.hardwareEraserActive) {
        this.hardwareEraserActive = false;
        this.refreshToolButtons();
      }
      this.scheduleAutosave();
    };

    drawCanvas.addEventListener("pointerup", () => finishStroke());
    drawCanvas.addEventListener("pointercancel", () => finishStroke());
    drawCanvas.addEventListener("lostpointercapture", () => finishStroke());
  }

  private eventToPoint(event: PointerEvent, canvasEl: HTMLCanvasElement): StrokePoint {
    const rect = canvasEl.getBoundingClientRect();
    const x = (event.clientX - rect.left) / Math.max(rect.width, 1);
    const y = (event.clientY - rect.top) / Math.max(rect.height, 1);
    return {
      x: Math.max(0, Math.min(1, x)),
      y: Math.max(0, Math.min(1, y)),
      pressure: event.pressure && event.pressure > 0 ? event.pressure : 0.5
    };
  }

  private getVisibleTool(): DrawTool {
    if (this.hardwareEraserActive || this.syntheticEraserActive) {
      return "eraser";
    }
    return this.activeTool;
  }

  private matchesSyntheticEraserKeyEvent(event: KeyboardEvent, configuredKey: string): boolean {
    const normalized = configuredKey.toUpperCase();
    if (event.key && event.key.toUpperCase() === normalized) {
      return true;
    }
    if (event.code && event.code.toUpperCase() === normalized) {
      return true;
    }

    // Some uinput-injected function keys appear as key="Unidentified" but preserve keyCode.
    const functionMatch = normalized.match(/^F([1-9]|1[0-9]|2[0-4])$/);
    if (functionMatch) {
      const functionNumber = Number(functionMatch[1]);
      const legacyFunctionKeyCode = 111 + functionNumber;
      if (event.keyCode === legacyFunctionKeyCode) {
        return true;
      }
    }

    return false;
  }

  private getActiveStrokeBaseSize(): number {
    if (this.activeTool === "highlighter") {
      return this.highlighterSize;
    }
    if (this.activeTool === "eraser") {
      return this.eraserSize;
    }
    return this.penSize;
  }

  private setActiveStrokeBaseSize(nextSize: number): void {
    const clamped = Math.max(1, Math.min(24, nextSize));
    if (this.activeTool === "highlighter") {
      this.highlighterSize = clamped;
      return;
    }
    if (this.activeTool === "eraser") {
      this.eraserSize = clamped;
      return;
    }
    this.penSize = clamped;
  }

  private resolveToolForPointerEvent(event: PointerEvent): DrawTool {
    const useHardwareEraser = this.isHardwareEraserEvent(event);
    this.hardwareEraserActive = useHardwareEraser;
    const useSyntheticEraser = this.syntheticEraserActive;
    this.refreshToolButtons();
    return useHardwareEraser || useSyntheticEraser ? "eraser" : this.activeTool;
  }

  private isHardwareEraserEvent(event: PointerEvent): boolean {
    const buttons = event.buttons ?? 0;
    const isPenEraserBits = (buttons & 32) === 32 || event.button === 5;

    if (event.pointerType === "pen") {
      return isPenEraserBits;
    }

    // Fallback for Linux/Electron setups where stylus input is exposed as mouse.
    const isMouseReportedStylus = event.pointerType === "mouse" && event.pressure > 0;
    const isMouseButtonEraser = event.button === 2 || event.button === 5 || (buttons & 2) === 2 || (buttons & 32) === 32;
    return isMouseReportedStylus && isMouseButtonEraser;
  }

  private getStrokesForPage(pageNumber: number): Stroke[] {
    let strokes = this.strokesByPage.get(pageNumber);
    if (!strokes) {
      strokes = [];
      this.strokesByPage.set(pageNumber, strokes);
    }
    return strokes;
  }

  private hasAnyStrokes(): boolean {
    for (const pageStrokes of this.strokesByPage.values()) {
      if (pageStrokes.length > 0) {
        return true;
      }
    }
    return false;
  }

  private pushHistoryAction(action: HistoryAction): void {
    this.undoStack.push(action);
    this.redoStack = [];
    this.refreshHistoryButtons();
  }

  private undoLastAction(): void {
    const action = this.undoStack.pop();
    if (!action) {
      return;
    }

    if (action.type === "add-stroke") {
      const pageStrokes = this.strokesByPage.get(action.pageNumber);
      if (pageStrokes && pageStrokes.length > 0) {
        pageStrokes.pop();
        if (pageStrokes.length === 0) {
          this.strokesByPage.delete(action.pageNumber);
        }
      }
      this.redoStack.push(action);
    } else {
      this.redoStack.push({
        type: "clear",
        previousPages: this.clonePagesMap(this.strokesByPage)
      });
      this.strokesByPage = this.clonePagesMap(action.previousPages);
    }

    this.renderAllPageStrokes();
    this.scheduleAutosave();
    this.refreshHistoryButtons();
  }

  private redoLastAction(): void {
    const action = this.redoStack.pop();
    if (!action) {
      return;
    }

    if (action.type === "add-stroke") {
      this.getStrokesForPage(action.pageNumber).push(this.cloneStroke(action.stroke));
      this.undoStack.push(action);
    } else {
      this.undoStack.push({
        type: "clear",
        previousPages: this.clonePagesMap(this.strokesByPage)
      });
      this.strokesByPage.clear();
    }

    this.renderAllPageStrokes();
    this.scheduleAutosave();
    this.refreshHistoryButtons();
  }

  private cloneStroke(stroke: Stroke): Stroke {
    return {
      tool: stroke.tool,
      color: stroke.color,
      baseSize: stroke.baseSize,
      inputMode: stroke.inputMode,
      points: stroke.points.map((point) => ({
        x: point.x,
        y: point.y,
        pressure: point.pressure
      }))
    };
  }

  private clonePagesMap(source: Map<number, Stroke[]>): Map<number, Stroke[]> {
    const cloned = new Map<number, Stroke[]>();
    for (const [pageNumber, strokes] of source.entries()) {
      cloned.set(
        pageNumber,
        strokes.map((stroke) => this.cloneStroke(stroke))
      );
    }
    return cloned;
  }

  private renderAllPageStrokes(): void {
    for (const pageNumber of this.pageLayers.keys()) {
      this.renderPageStrokes(pageNumber);
    }
  }

  private renderPageStrokes(pageNumber: number): void {
    const layer = this.pageLayers.get(pageNumber);
    if (!layer) {
      return;
    }

    const { drawCanvas, drawCtx } = layer;
    drawCtx.clearRect(0, 0, drawCanvas.width, drawCanvas.height);
    const pageStrokes = this.strokesByPage.get(pageNumber) ?? [];
    for (const stroke of pageStrokes) {
      this.drawStroke(drawCanvas, drawCtx, stroke);
    }
  }

  private drawStroke(canvasEl: HTMLCanvasElement, ctx: CanvasRenderingContext2D | undefined, stroke: Stroke): void {
    if (!ctx) {
      return;
    }
    if (stroke.points.length === 0) {
      return;
    }

    const renderPoints = this.getRenderablePoints(stroke);
    if (renderPoints.length === 0) {
      return;
    }

    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.globalCompositeOperation = stroke.tool === "eraser" ? "destination-out" : "source-over";

    if (stroke.tool === "highlighter") {
      ctx.globalAlpha = 0.28;
      ctx.strokeStyle = stroke.color;
    } else {
      ctx.strokeStyle = stroke.color;
    }

    if (stroke.tool === "highlighter") {
      if (renderPoints.length < 2) {
        ctx.restore();
        return;
      }
      const first = renderPoints[0];
      const last = renderPoints[renderPoints.length - 1];
      ctx.lineWidth = this.pointLineWidth(stroke, last.pressure, canvasEl);
      ctx.beginPath();
      ctx.moveTo(first.x * canvasEl.width, first.y * canvasEl.height);
      if (stroke.inputMode === "line") {
        ctx.lineTo(last.x * canvasEl.width, last.y * canvasEl.height);
      } else {
        for (let i = 1; i < renderPoints.length; i += 1) {
          const point = renderPoints[i];
          ctx.lineTo(point.x * canvasEl.width, point.y * canvasEl.height);
        }
      }
      ctx.stroke();
      ctx.restore();
      return;
    }

    if (stroke.tool === "pen" && stroke.inputMode === "line") {
      if (renderPoints.length < 2) {
        ctx.restore();
        return;
      }
      const first = renderPoints[0];
      const last = renderPoints[renderPoints.length - 1];
      ctx.lineWidth = this.pointLineWidth(stroke, last.pressure, canvasEl);
      ctx.beginPath();
      ctx.moveTo(first.x * canvasEl.width, first.y * canvasEl.height);
      ctx.lineTo(last.x * canvasEl.width, last.y * canvasEl.height);
      ctx.stroke();
      ctx.restore();
      return;
    }

    if (renderPoints.length === 1) {
      const point = renderPoints[0];
      const radius = this.pointLineWidth(stroke, point.pressure, canvasEl) / 2;
      ctx.beginPath();
      ctx.arc(point.x * canvasEl.width, point.y * canvasEl.height, radius, 0, Math.PI * 2);
      if (stroke.tool === "eraser") {
        ctx.fillStyle = "rgba(0,0,0,1)";
      } else {
        ctx.fillStyle = stroke.color;
      }
      ctx.fill();
      ctx.restore();
      return;
    }

    for (let i = 1; i < renderPoints.length; i += 1) {
      const prev = renderPoints[i - 1];
      const curr = renderPoints[i];
      ctx.lineWidth = this.pointLineWidth(stroke, curr.pressure, canvasEl);
      ctx.beginPath();
      ctx.moveTo(prev.x * canvasEl.width, prev.y * canvasEl.height);
      ctx.lineTo(curr.x * canvasEl.width, curr.y * canvasEl.height);
      ctx.stroke();
    }

    ctx.restore();
  }

  private getRenderablePoints(stroke: Stroke): StrokePoint[] {
    if (stroke.inputMode === "line") {
      return stroke.points;
    }
    if (stroke.tool === "eraser") {
      return stroke.points;
    }
    if (stroke.points.length < 3) {
      return stroke.points;
    }

    // Use Chaikin corner cutting to reduce jitter in freehand pen/highlighter strokes.
    let smoothed = stroke.points.map((point) => ({
      x: point.x,
      y: point.y,
      pressure: point.pressure
    }));

    const iterations = smoothed.length > 16 ? 2 : 1;
    for (let pass = 0; pass < iterations; pass += 1) {
      if (smoothed.length < 3) {
        break;
      }
      const next: StrokePoint[] = [smoothed[0]];
      for (let i = 0; i < smoothed.length - 1; i += 1) {
        const a = smoothed[i];
        const b = smoothed[i + 1];
        next.push({
          x: a.x * 0.75 + b.x * 0.25,
          y: a.y * 0.75 + b.y * 0.25,
          pressure: a.pressure * 0.75 + b.pressure * 0.25
        });
        next.push({
          x: a.x * 0.25 + b.x * 0.75,
          y: a.y * 0.25 + b.y * 0.75,
          pressure: a.pressure * 0.25 + b.pressure * 0.75
        });
      }
      next.push(smoothed[smoothed.length - 1]);
      smoothed = next;
    }

    return smoothed;
  }

  private pointLineWidth(stroke: Stroke, pressure: number, canvasEl: HTMLCanvasElement): number {
    const deviceScale = Math.max(1, canvasEl.width / Math.max(canvasEl.clientWidth, 1));
    if (stroke.tool === "eraser") {
      return stroke.baseSize * deviceScale;
    }
    if (stroke.tool === "highlighter") {
      return stroke.baseSize * (0.85 + pressure * 0.3) * deviceScale;
    }
    return stroke.baseSize * (0.45 + pressure * 0.9) * deviceScale;
  }

  private scheduleAutosave(): void {
    if (this.saveTimeout !== null) {
      window.clearTimeout(this.saveTimeout);
    }
    this.saveTimeout = window.setTimeout(async () => {
      await this.saveAnnotations(false);
    }, 700);
  }

  private async loadAnnotations(): Promise<void> {
    if (!this.annotationPath) {
      return;
    }
    const exists = await this.app.vault.adapter.exists(this.annotationPath);
    if (!exists) {
      return;
    }

    try {
      const content = await this.app.vault.adapter.read(this.annotationPath);
      const parsed = JSON.parse(content) as Partial<AnnotationDocument> & { strokes?: Stroke[] };

      const addValidStroke = (pageNumber: number, stroke: Stroke) => {
        if (
          (stroke.tool === "pen" || stroke.tool === "highlighter" || stroke.tool === "eraser") &&
          typeof stroke.color === "string" &&
          typeof stroke.baseSize === "number" &&
          Array.isArray(stroke.points)
        ) {
          this.getStrokesForPage(pageNumber).push(stroke);
        }
      };

      if (parsed.pages && typeof parsed.pages === "object") {
        for (const [rawPage, strokes] of Object.entries(parsed.pages)) {
          const pageNumber = Number(rawPage);
          if (!Number.isInteger(pageNumber) || pageNumber < 1 || !Array.isArray(strokes)) {
            continue;
          }
          for (const stroke of strokes) {
            addValidStroke(pageNumber, stroke);
          }
        }
      } else if (Array.isArray(parsed.strokes)) {
        // Backward compatibility with the older single-layer format.
        for (const stroke of parsed.strokes) {
          addValidStroke(1, stroke);
        }
      }

      if (typeof parsed.zoom === "number" && Number.isFinite(parsed.zoom)) {
        this.zoomScale = this.clampZoomScale(parsed.zoom);
      }
    } catch (error) {
      console.error(error);
      new Notice("Could not load saved annotations for this PDF.");
    }
  }

  private async saveAnnotations(showNotice: boolean): Promise<void> {
    if (!this.annotationPath || !this.file) {
      return;
    }
    const pages: Record<string, Stroke[]> = {};
    for (const [pageNumber, strokes] of this.strokesByPage.entries()) {
      pages[String(pageNumber)] = strokes;
    }

    const documentData: AnnotationDocument = {
      version: 2,
      sourcePdfPath: this.file.path,
      updatedAt: new Date().toISOString(),
      pages,
      zoom: this.zoomScale
    };

    try {
      await this.app.vault.adapter.write(this.annotationPath, JSON.stringify(documentData, null, 2));
      if (showNotice) {
        new Notice(`Saved annotations to ${this.annotationPath}`);
      }
    } catch (error) {
      console.error(error);
      new Notice("Failed to save PDF annotations.");
    }
  }
}

export default class ObsidianHandwritingPlugin extends Plugin {
  private isAutoSwitchingPdfView = false;
  settings: ObsidianHandwritingSettings = { ...DEFAULT_SETTINGS };

  async onload(): Promise<void> {
    await this.loadSettings();

    const workerVaultPath = normalizePath(
      `${this.app.vault.configDir}/plugins/${this.manifest.id}/pdf.worker.mjs`
    );
    GlobalWorkerOptions.workerSrc = this.app.vault.adapter.getResourcePath(workerVaultPath);

    this.registerView(PDF_ANNOTATION_VIEW_TYPE, (leaf) => new PdfAnnotationView(leaf, this));
    this.addSettingTab(new ObsidianHandwritingSettingsTab(this.app, this));

    this.registerEvent(this.app.workspace.on("file-open", (file) => {
      if (!file || file.extension.toLowerCase() !== "pdf" || this.isAutoSwitchingPdfView) {
        return;
      }

      const leaf = this.app.workspace.activeLeaf;
      if (!leaf || leaf.getViewState().type === PDF_ANNOTATION_VIEW_TYPE) {
        return;
      }

      this.isAutoSwitchingPdfView = true;
      void leaf
        .setViewState({
          type: PDF_ANNOTATION_VIEW_TYPE,
          active: true,
          state: { file: file.path }
        })
        .then(() => {})
        .catch((error) => {
          console.error(error);
          new Notice("Failed to switch PDF into annotation view.");
        })
        .finally(() => {
          this.isAutoSwitchingPdfView = false;
        });
    }));
  }

  onunload(): void {
    // Resources are handled by modal close/dispose.
  }

  getSyntheticEraserConfig(): { enabled: boolean; key: string } {
    return {
      enabled: this.settings.enableSyntheticEraserKey,
      key: this.settings.syntheticEraserKey
    };
  }

  async loadSettings(): Promise<void> {
    const loaded = (await this.loadData()) as Partial<ObsidianHandwritingSettings> | null;
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...loaded
    };
    this.settings.syntheticEraserKey = this.normalizeSyntheticKey(this.settings.syntheticEraserKey);
  }

  async saveSettings(): Promise<void> {
    this.settings.syntheticEraserKey = this.normalizeSyntheticKey(this.settings.syntheticEraserKey);
    await this.saveData(this.settings);
  }

  normalizeSyntheticKey(rawKey: string): string {
    const normalized = rawKey.trim().toUpperCase();
    return normalized.length > 0 ? normalized : DEFAULT_SETTINGS.syntheticEraserKey;
  }
}

class ObsidianHandwritingSettingsTab extends PluginSettingTab {
  private readonly plugin: ObsidianHandwritingPlugin;

  constructor(app: App, plugin: ObsidianHandwritingPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("Enable synthetic eraser key")
      .setDesc("Treat a configured key as temporary eraser while it is held.")
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.enableSyntheticEraserKey).onChange(async (value) => {
          this.plugin.settings.enableSyntheticEraserKey = value;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName("Synthetic eraser key")
      .setDesc("Keyboard key used for temporary eraser mode (for example F20).")
      .addText((text) => {
        text
          .setPlaceholder("F20")
          .setValue(this.plugin.settings.syntheticEraserKey)
          .onChange(async (value) => {
            this.plugin.settings.syntheticEraserKey = this.plugin.normalizeSyntheticKey(value);
            await this.plugin.saveSettings();
          });
      });
  }
}
