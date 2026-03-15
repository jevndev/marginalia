import { App, FileView, Notice, Plugin, PluginSettingTab, Setting, TFile, WorkspaceLeaf, normalizePath } from "obsidian";
import { GlobalWorkerOptions, getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PDFPageProxy } from "pdfjs-dist/types/src/display/api";

const PDF_ANNOTATION_VIEW_TYPE = "obsidian-handwriting-pdf";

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
  drawCanvas: HTMLCanvasElement;
  drawCtx: CanvasRenderingContext2D;
}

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
  private pageLayers = new Map<number, PageLayer>();
  private strokesByPage = new Map<number, Stroke[]>();
  private currentStroke: Stroke | null = null;
  private currentPageNumber: number | null = null;
  private activeTool: DrawTool = "pen";
  private hardwareEraserActive = false;
  private syntheticEraserActive = false;
  private refreshToolButtons: () => void = () => {};
  private penColor = "#131313";
  private penSize = 2.8;
  private highlighterSize = 12;
  private eraserSize = 18;
  private saveTimeout: number | null = null;
  private renderToken = 0;

  constructor(leaf: WorkspaceLeaf, plugin: ObsidianHandwritingPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.navigation = true;
  }

  getViewType(): string {
    return PDF_ANNOTATION_VIEW_TYPE;
  }

  getDisplayText(): string {
    return this.file ? `${this.file.name} Annotations` : "PDF Annotations";
  }

  getIcon(): string {
    return "pen-tool";
  }

  async onOpen(): Promise<void> {
    console.info("[obsidian-handwriting] annotation view onOpen", {
      file: this.file?.path ?? null,
      viewType: this.getViewType()
    });
    this.contentEl.empty();
    this.contentEl.addClass("ohw-view");
    this.rootEl = this.contentEl.createDiv({ cls: "ohw-root" });
    this.toolbarEl = this.rootEl.createDiv({ cls: "ohw-toolbar" });
    this.pagesHostEl = this.rootEl.createDiv({ cls: "ohw-pages-host" });
    this.pagesHostEl.addEventListener(
      "pointerdown",
      (event) => {
        this.logDomInputEvent("pages-host:pointerdown", event);
      },
      true
    );
    this.pagesHostEl.addEventListener(
      "mousedown",
      (event) => {
        this.logDomInputEvent("pages-host:mousedown", event);
      },
      true
    );
    this.pagesHostEl.addEventListener(
      "touchstart",
      (event) => {
        this.logDomInputEvent("pages-host:touchstart", event);
      },
      true
    );

    this.registerDomEvent(window, "keydown", (event) => {
      const syntheticConfig = this.plugin.getSyntheticEraserConfig();
      if (!syntheticConfig.enabled || !this.matchesSyntheticEraserKeyEvent(event, syntheticConfig.key)) {
        return;
      }
      if (!this.syntheticEraserActive) {
        this.syntheticEraserActive = true;
        this.refreshToolButtons();
        console.info("[obsidian-handwriting] synthetic eraser active", { key: syntheticConfig.key });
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
        console.info("[obsidian-handwriting] synthetic eraser inactive", { key: syntheticConfig.key });
      }
    }, true);

    this.registerDomEvent(window, "blur", () => {
      if (this.syntheticEraserActive) {
        this.syntheticEraserActive = false;
        this.refreshToolButtons();
      }
    });

    this.buildToolbar();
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
    console.info("[obsidian-handwriting] annotation view onLoadFile", { file: file.path });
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
    console.info("[obsidian-handwriting] loadFileIntoView", { file: file.path });
    this.file = file;
    this.annotationPath = `${file.path}.handwriting.json`;
    this.leaf.setEphemeralState({ file: file.path });
    this.clearViewState();
    await this.loadAnnotations();
    await this.renderPdfPages();
  }

  private clearViewState(): void {
    this.renderToken += 1;
    this.pageLayers.clear();
    this.strokesByPage.clear();
    this.currentStroke = null;
    this.currentPageNumber = null;
    this.hardwareEraserActive = false;
    this.syntheticEraserActive = false;
    if (this.pagesHostEl) {
      this.pagesHostEl.empty();
    }
  }

  private buildToolbar(): void {
    const toolbar = this.toolbarEl;
    toolbar.empty();

    const penBtn = toolbar.createEl("button", { text: "Pen", cls: "mod-cta" });
    const highlighterBtn = toolbar.createEl("button", { text: "Highlighter" });
    const eraserBtn = toolbar.createEl("button", { text: "Eraser" });
    const saveBtn = toolbar.createEl("button", { text: "Save" });
    const clearBtn = toolbar.createEl("button", { text: "Clear" });

    const colorInput = toolbar.createEl("input", { type: "color" });
    colorInput.value = this.penColor;
    colorInput.title = "Pen color";

    const sizeLabel = toolbar.createSpan({ text: "Stroke size" });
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

    saveBtn.addEventListener("click", async () => {
      await this.saveAnnotations(true);
    });

    clearBtn.addEventListener("click", () => {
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

  private async renderPdfPages(): Promise<void> {
    console.info("[obsidian-handwriting] renderPdfPages:start", {
      file: this.file?.path ?? null
    });
    if (!this.file) {
      this.pagesHostEl.empty();
      this.pagesHostEl.createDiv({ cls: "ohw-status", text: "Open a PDF to annotate." });
      return;
    }

    const renderId = this.renderToken + 1;
    this.renderToken = renderId;

    this.pageLayers.clear();
    this.pagesHostEl.empty();
    const statusEl = this.pagesHostEl.createDiv({ cls: "ohw-status", text: "Rendering PDF pages..." });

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
      this.renderAllPageStrokes();
      console.info("[obsidian-handwriting] renderPdfPages:done", { pages: pdf.numPages });
      new Notice(`Loaded ${pdf.numPages} pages for annotation.`);
    } catch (error) {
      console.error(error);
      statusEl.setText("Could not render PDF. See console for details.");
      new Notice("Failed to render PDF pages for annotation.");
    }
  }

  private async renderSinglePage(pageNumber: number, page: PDFPageProxy): Promise<void> {
    const baseViewport = page.getViewport({ scale: 1 });
    const availableCssWidth = Math.max(320, this.pagesHostEl.clientWidth - 24);
    const fitScale = availableCssWidth / Math.max(baseViewport.width, 1);
    const viewport = page.getViewport({ scale: fitScale });
    const deviceScale = window.devicePixelRatio || 1;

    const pageWrap = this.pagesHostEl.createDiv({ cls: "ohw-page-wrap" });
    pageWrap.createDiv({ cls: "ohw-page-label", text: `Page ${pageNumber}` });

    const pageStack = pageWrap.createDiv({ cls: "ohw-page-stack" });

    const pdfCanvas = pageStack.createEl("canvas", { cls: "ohw-pdf-canvas" });
    pdfCanvas.width = Math.floor(viewport.width * deviceScale);
    pdfCanvas.height = Math.floor(viewport.height * deviceScale);
    pdfCanvas.style.width = `${viewport.width}px`;
    pdfCanvas.style.height = `${viewport.height}px`;

    const pdfCtx = pdfCanvas.getContext("2d");
    if (!pdfCtx) {
      throw new Error(`Unable to initialize PDF canvas context for page ${pageNumber}.`);
    }
    pdfCtx.setTransform(deviceScale, 0, 0, deviceScale, 0, 0);
    await page.render({ canvas: pdfCanvas, canvasContext: pdfCtx, viewport }).promise;

    const drawCanvas = pageStack.createEl("canvas", { cls: "ohw-draw-canvas" });
    drawCanvas.width = pdfCanvas.width;
    drawCanvas.height = pdfCanvas.height;
    drawCanvas.style.width = pdfCanvas.style.width;
    drawCanvas.style.height = pdfCanvas.style.height;

    const drawCtx = drawCanvas.getContext("2d");
    if (!drawCtx) {
      throw new Error(`Unable to initialize annotation canvas context for page ${pageNumber}.`);
    }

    this.pageLayers.set(pageNumber, { pageNumber, drawCanvas, drawCtx });
    console.info("[obsidian-handwriting] draw canvas ready", {
      pageNumber,
      drawWidth: drawCanvas.width,
      drawHeight: drawCanvas.height,
      cssWidth: drawCanvas.style.width,
      cssHeight: drawCanvas.style.height,
      pointerEvents: drawCanvas.style.pointerEvents || "(default)",
      zIndex: drawCanvas.style.zIndex || "(default)"
    });
    this.setupPointerHandlersForPage(pageNumber, drawCanvas);
  }

  private setupPointerHandlersForPage(pageNumber: number, drawCanvas: HTMLCanvasElement): void {
    drawCanvas.addEventListener("contextmenu", (event) => {
      // Some stylus erasers are reported as right-click; keep canvas input uninterrupted.
      event.preventDefault();
    });

    drawCanvas.addEventListener("mousedown", (event) => {
      this.logDomInputEvent(`canvas:mousedown:p${pageNumber}`, event);
    });

    drawCanvas.addEventListener("touchstart", (event) => {
      this.logDomInputEvent(`canvas:touchstart:p${pageNumber}`, event);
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
      this.logPointerDebug("pointerdown", pageNumber, event, strokeTool);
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
        this.getStrokesForPage(pageNumber).push(this.currentStroke);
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
    console.info("[obsidian-handwriting] tool resolution", {
      pointerType: event.pointerType,
      button: event.button,
      buttons: event.buttons,
      pressure: event.pressure,
      tiltX: event.tiltX,
      tiltY: event.tiltY,
      twist: event.twist,
      selectedTool: this.activeTool,
      hardwareEraserActive: useHardwareEraser,
      syntheticEraserActive: useSyntheticEraser,
      resolvedTool: useHardwareEraser || useSyntheticEraser ? "eraser" : this.activeTool
    });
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

  private logPointerDebug(phase: string, pageNumber: number, event: PointerEvent, resolvedTool: DrawTool): void {
    console.info("[obsidian-handwriting] pointer event", {
      phase,
      pageNumber,
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      button: event.button,
      buttons: event.buttons,
      pressure: event.pressure,
      tiltX: event.tiltX,
      tiltY: event.tiltY,
      twist: event.twist,
      width: event.width,
      height: event.height,
      activeTool: this.activeTool,
      hardwareEraserActive: this.hardwareEraserActive,
      resolvedTool
    });
  }

  private logDomInputEvent(label: string, event: Event): void {
    const target = event.target as HTMLElement | null;
    const currentTarget = event.currentTarget as HTMLElement | null;
    const base = {
      label,
      type: event.type,
      targetTag: target?.tagName,
      targetClass: target?.className,
      currentTargetTag: currentTarget?.tagName,
      currentTargetClass: currentTarget?.className
    };

    if (event instanceof PointerEvent) {
      console.info("[obsidian-handwriting] dom input", {
        ...base,
        pointerType: event.pointerType,
        button: event.button,
        buttons: event.buttons,
        pressure: event.pressure,
        width: event.width,
        height: event.height
      });
      return;
    }

    if (event instanceof MouseEvent) {
      console.info("[obsidian-handwriting] dom input", {
        ...base,
        button: event.button,
        buttons: event.buttons
      });
      return;
    }

    if (event instanceof TouchEvent) {
      console.info("[obsidian-handwriting] dom input", {
        ...base,
        touches: event.touches.length,
        targetTouches: event.targetTouches.length,
        changedTouches: event.changedTouches.length
      });
      return;
    }

    console.info("[obsidian-handwriting] dom input", base);
  }

  private getStrokesForPage(pageNumber: number): Stroke[] {
    let strokes = this.strokesByPage.get(pageNumber);
    if (!strokes) {
      strokes = [];
      this.strokesByPage.set(pageNumber, strokes);
    }
    return strokes;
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
      if (stroke.points.length < 2) {
        ctx.restore();
        return;
      }
      const first = stroke.points[0];
      const last = stroke.points[stroke.points.length - 1];
      ctx.lineWidth = this.pointLineWidth(stroke, last.pressure, canvasEl);
      ctx.beginPath();
      ctx.moveTo(first.x * canvasEl.width, first.y * canvasEl.height);
      if (stroke.inputMode === "line") {
        ctx.lineTo(last.x * canvasEl.width, last.y * canvasEl.height);
      } else {
        for (let i = 1; i < stroke.points.length; i += 1) {
          const point = stroke.points[i];
          ctx.lineTo(point.x * canvasEl.width, point.y * canvasEl.height);
        }
      }
      ctx.stroke();
      ctx.restore();
      return;
    }

    if (stroke.tool === "pen" && stroke.inputMode === "line") {
      if (stroke.points.length < 2) {
        ctx.restore();
        return;
      }
      const first = stroke.points[0];
      const last = stroke.points[stroke.points.length - 1];
      ctx.lineWidth = this.pointLineWidth(stroke, last.pressure, canvasEl);
      ctx.beginPath();
      ctx.moveTo(first.x * canvasEl.width, first.y * canvasEl.height);
      ctx.lineTo(last.x * canvasEl.width, last.y * canvasEl.height);
      ctx.stroke();
      ctx.restore();
      return;
    }

    if (stroke.points.length === 1) {
      const point = stroke.points[0];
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

    for (let i = 1; i < stroke.points.length; i += 1) {
      const prev = stroke.points[i - 1];
      const curr = stroke.points[i];
      ctx.lineWidth = this.pointLineWidth(stroke, curr.pressure, canvasEl);
      ctx.beginPath();
      ctx.moveTo(prev.x * canvasEl.width, prev.y * canvasEl.height);
      ctx.lineTo(curr.x * canvasEl.width, curr.y * canvasEl.height);
      ctx.stroke();
    }

    ctx.restore();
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
      pages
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

    console.info("[obsidian-handwriting] plugin loaded", {
      version: this.manifest.version,
      loadedAt: new Date().toISOString()
    });

    const workerVaultPath = normalizePath(
      `${this.app.vault.configDir}/plugins/${this.manifest.id}/pdf.worker.mjs`
    );
    GlobalWorkerOptions.workerSrc = this.app.vault.adapter.getResourcePath(workerVaultPath);

    this.registerView(PDF_ANNOTATION_VIEW_TYPE, (leaf) => new PdfAnnotationView(leaf, this));
    this.addSettingTab(new ObsidianHandwritingSettingsTab(this.app, this));

    this.registerDomEvent(window, "pointerdown", (event) => {
      console.info("[obsidian-handwriting] global:pointerdown", {
        pointerType: event.pointerType,
        button: event.button,
        buttons: event.buttons,
        pressure: event.pressure,
        targetTag: (event.target as HTMLElement | null)?.tagName,
        targetClass: (event.target as HTMLElement | null)?.className
      });
    }, true);

    this.registerDomEvent(window, "mousedown", (event) => {
      console.info("[obsidian-handwriting] global:mousedown", {
        button: event.button,
        buttons: event.buttons,
        targetTag: (event.target as HTMLElement | null)?.tagName,
        targetClass: (event.target as HTMLElement | null)?.className
      });
    }, true);

    this.registerEvent(this.app.workspace.on("file-open", (file) => {
      console.info("[obsidian-handwriting] workspace:file-open", {
        file: file?.path ?? null,
        extension: file?.extension ?? null,
        autoSwitchBusy: this.isAutoSwitchingPdfView
      });
      if (!file || file.extension.toLowerCase() !== "pdf" || this.isAutoSwitchingPdfView) {
        return;
      }

      const leaf = this.app.workspace.activeLeaf;
      console.info("[obsidian-handwriting] workspace:auto-switch-check", {
        hasLeaf: Boolean(leaf),
        leafType: leaf?.getViewState().type ?? null
      });
      if (!leaf || leaf.getViewState().type === PDF_ANNOTATION_VIEW_TYPE) {
        return;
      }

      this.isAutoSwitchingPdfView = true;
      console.info("[obsidian-handwriting] workspace:auto-switch-start", { file: file.path });
      void leaf
        .setViewState({
          type: PDF_ANNOTATION_VIEW_TYPE,
          active: true,
          state: { file: file.path }
        })
        .then(() => {
          console.info("[obsidian-handwriting] workspace:auto-switch-done", { file: file.path });
        })
        .catch((error) => {
          console.error(error);
          new Notice("Failed to switch PDF into annotation view.");
        })
        .finally(() => {
          this.isAutoSwitchingPdfView = false;
        });
    }));

    this.addCommand({
      id: "annotate-active-pdf",
      name: "Open active PDF in annotation view",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension.toLowerCase() !== "pdf") {
          return false;
        }
        if (!checking) {
          const leaf = this.app.workspace.activeLeaf;
          if (!leaf) {
            new Notice("No active leaf is available for PDF annotation.");
            return false;
          }
          void leaf.setViewState({
            type: PDF_ANNOTATION_VIEW_TYPE,
            active: true,
            state: { file: file.path }
          });
        }
        return true;
      }
    });

    this.addCommand({
      id: "show-handwriting-ready-notice",
      name: "Show handwriting plugin notice",
      callback: () => {
        new Notice("Obsidian Handwriting plugin is loaded.");
      }
    });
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
