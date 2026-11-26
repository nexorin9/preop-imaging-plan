/**
 * 术前影像测量方案系统 · 视口区装配（T46）。
 *
 * 视口区是本界面**唯一的主角**：术者在这里看片、量尺寸。这里做的事：
 *
 * 1. **取序列、取层、取像素**：序列清单 → 选定序列 → 选定层 → WADO-RS 像素。
 *    像素由服务端代取（凭据只发往受信归档根），浏览器只跟本服务说话。
 * 2. **三种测量工具**：长度（两点）、双向（两组点）、椭圆 ROI（拖拽框）。
 *    画到一半可以取消；画完了落库（新画一条 / 重画一条）。
 * 3. **缩放与平移**：滚轮缩放（锚点不跑）、拖拽平移。测量点记在**影像像素坐标**里，
 *    所以缩放平移之后，测量仍然指着同一层同一处。
 * 4. **层号常驻**：视口角标一直显示当前层号与序列 UID（可复制），
 *    测量条目带同一组引用——「这个数来自哪个序列的哪一层」在画面上就看得见。
 *
 * 界面不自己判定任何业务事实：就绪、徽标、降级原因都来自服务端载荷；
 * 测值一律由服务端几何算子算（界面只做实时预估，落库前由服务端重算）。
 */

import { h } from './dom.ts';
import { iconEl } from './icons.ts';
import { renderEmptyState, renderErrorBlock, renderLoadingState } from './state-dom.ts';
import { happenedText } from './ui-states.ts';
import { renderViewport, type OverlayMeasurement, type ViewportTheme } from './viewport-render.ts';
import {
  appendDraftPoint,
  cancelDraft,
  computeReadout,
  fitTransform,
  isDraftComplete,
  panBy,
  screenToImage,
  startDraft,
  toPhysicalPoints,
  toPixelPoints,
  zoomAt,
  type ImagePoint,
  type MeasurementTool,
  type PixelSpacing,
  type ToolDraft,
  type ViewportTransform,
} from './viewport-model.ts';

/* -------------------------------------------------------------------------- */
/* 载荷类型                                                                     */
/* -------------------------------------------------------------------------- */

/** 视口要显示的台次事实。 */
export interface ViewportCase {
  case_id: string;
  encounter_no: string;
  body_part?: string;
}

/** 序列清单里的一条。 */
interface SeriesItem {
  series_instance_uid: string;
  study_instance_uid: string;
  modality?: string;
  series_description?: string;
  rows?: number;
  columns?: number;
  pixel_spacing?: number[];
  usable: boolean;
  archive_ready: boolean;
  reason?: string;
  frames: Array<{ sop_instance_uid: string; instance_number: number | null; frame_number: number }>;
}

/** 序列清单载荷。 */
interface SeriesPayload {
  ok: boolean;
  case_id: string;
  series: SeriesItem[];
  code?: string;
  message: string;
  badge: string;
  tone: 'error' | 'warning' | 'neutral';
  action: string;
  scope?: 'this_case' | 'all_cases';
}

/** 取帧载荷。 */
interface FramePayload {
  ok: boolean;
  study_instance_uid: string;
  series_instance_uid: string;
  sop_instance_uid: string;
  frame_number: number;
  instance_number: number | null;
  rows: number | null;
  columns: number | null;
  pixel_spacing: number[] | null;
  window_center?: number;
  window_width?: number;
  modality?: string;
  series_description?: string;
  source: 'rendered' | 'frames';
  degraded: boolean;
  note?: string;
  content_type: string;
  byte_length: number;
  image_base64: string;
  code?: string;
  message: string;
  badge: string;
  tone: 'error' | 'warning' | 'neutral';
  action: string;
}

/** 库里的一条测量（坐标是毫米）。 */
interface StoredMeasurement {
  measurement_id: string;
  tool_name: MeasurementTool;
  unit: string;
  points: ImagePoint[];
  length: number | null;
  shortest_diameter: number | null;
  longest_diameter: number | null;
  sop_instance_uid: string | null;
  frame_number: number | null;
  revision: number;
}

export interface ViewportOptions {
  /** 取当前选中的台次（null = 未选台次）。 */
  getCase: () => ViewportCase | null;
  /** 取当前操作人工号（写入测量时用）。 */
  getActor: () => string;
  /** fetch 实现（默认用全局 fetch）。 */
  fetchImpl?: typeof fetch;
}

/** 视口控制器。 */
export interface ViewportController {
  /** 视口面板元素（挂到主屏的中栏）。 */
  element: HTMLElement;
  /** 台次切换后调用（重新取序列与像素）。 */
  refresh: () => void;
  /**
   * 定位到指定序列的指定层（方案条目列点行时调用）。
   *
   * 返回 false 表示「这条序列当前不在视口里」——调用方要把原因说给术者听，
   * 不能留一个空白视口让人以为系统坏了。
   */
  gotoLayer: (target: { seriesUid: string; frameNumber: number | null; measurementId?: string }) => Promise<boolean>;
}

/** 默认像素间距（归档没给时按 1mm/像素兜底，并在界面上标注）。 */
const FALLBACK_SPACING: PixelSpacing = { column: 1, row: 1 };

/**
 * 从 CSS 令牌读一个颜色（运行时读取，源码里不写死色值）。
 *
 * 令牌缺失时退回页面继承的文字色（由浏览器解析成真实颜色），
 * 再不行用系统色关键字——**任何情况下都不在源码里写裸色值**。
 */
function readToken(name: string): string {
  const root = getComputedStyle(document.documentElement);
  const value = root.getPropertyValue(name).trim();
  if (value) return value;
  const inherited = root.getPropertyValue('color').trim();
  return inherited || 'canvastext';
}

/** 读令牌组成绘制主题。 */
function readTheme(): ViewportTheme {
  return {
    canvas: readToken('--color-canvas'),
    measure: readToken('--color-primary'),
    endpoint: readToken('--color-primary-fg'),
    active: readToken('--color-warning-text'),
    text: readToken('--color-text'),
    draft: readToken('--color-text-muted'),
  };
}

/** base64 → 字节。 */
function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * 挂载视口区。
 *
 * 返回的控制器带 `refresh()`：台次切换时调它，它会重新取序列与像素。
 */
export function mountViewport(options: ViewportOptions): ViewportController {
  const fetchImpl = options.fetchImpl ?? ((globalThis as unknown as { fetch: typeof fetch }).fetch);

  /* --- 内部状态 ------------------------------------------------------- */
  let series: SeriesItem[] = [];
  let selectedSeriesUid: string | null = null;
  let selectedFrameNumber = 1;
  let frame: FramePayload | null = null;
  let bitmap: unknown = null;
  let spacing: PixelSpacing = FALLBACK_SPACING;
  let transform: ViewportTransform = { scale: 1, offsetX: 0, offsetY: 0 };
  let draft: ToolDraft | null = null;
  let activeTool: MeasurementTool | 'pan' = 'length';
  let measurements: StoredMeasurement[] = [];
  /** 正在重画的测量（重画完成后走 PUT 而不是 POST）。 */
  let redrawTargetId: string | null = null;
  /** 选中的测量（点它可以重画）。 */
  let selectedMeasurementId: string | null = null;
  let status: 'idle' | 'loading' | 'ready' | 'empty' | 'error' = 'idle';
  let statusText = '';
  let statusTone: 'error' | 'warning' | 'neutral' = 'neutral';
  let statusAction = '';
  /** 状态码（错态三段的第一段）：能贴进工单问信息科。 */
  let statusCode = '';
  /** 影响范围（这一台挂了还是全部挂了）。 */
  let statusScope: 'this_case' | 'all_cases' | null = null;
  /** 当前正在等的请求串（加载态里可复制的一行）。 */
  let pendingRequestUrl = '';
  /** 加载态的上下文（读序列 / 取像素）。 */
  let loadingContext: 'archive_series' | 'archive_frame' = 'archive_series';
  /** 行内错误提示（提交测量失败等**不遮住影像**的小错）。 */
  let inlineError = '';
  /** 行内提示的下一步动作。 */
  let inlineAction = '';
  let panning = false;
  let panStart: ImagePoint | null = null;

  /* --- DOM ------------------------------------------------------------ */
  const panel = h('section', { class: 'panel viewport', 'aria-label': '影像视口区' });
  const head = h('div', { class: 'panel__head' });
  const body = h('div', { class: 'panel__body' });
  panel.append(head, body);

  const canvas = h('canvas', {
    class: 'viewport__canvas',
    role: 'img',
    'aria-label': '归档影像视口',
  });
  const stage = h('div', { class: 'viewport__stage' });
  const frameBox = h('div', { class: 'viewport__frame' });
  const toolbar = h('div', { class: 'viewport__tools', role: 'toolbar', 'aria-label': '测量工具' });
  const badge = h('span', { class: 'viewport__corner' });
  const readout = h('span', { class: 'viewport__readout', hidden: true });
  const hint = h('span', { class: 'viewport__hint' });
  /**
   * 状态层：盖在画布上方，承载加载态 / 空态 / 错态。
   *
   * 为什么单独一层而不是画在画布里：画布上要放的是**影像**，一有状态遮罩
   * 就看不清片子了。状态层是绝对定位的薄层，有内容才出现。
   */
  const stateLayer = h('div', { class: 'viewport__state', hidden: true, 'data-state': 'none' });
  frameBox.append(canvas, toolbar, badge, readout, hint, stateLayer);
  stage.append(frameBox);

  const seriesSelect = h('select', { class: 'viewport__select', 'aria-label': '归档序列' }) as HTMLSelectElement;
  const layerLabel = h('span', { class: 'viewport__layer', text: '层 —' });
  const layerPrev = h(
    'button',
    { class: 'btn btn--icon', type: 'button', 'aria-label': '上一层', title: '上一层' },
    [h('span', { class: 'btn__icon' }, [iconEl('chevron-up', 16)])],
  );
  const layerNext = h(
    'button',
    { class: 'btn btn--icon', type: 'button', 'aria-label': '下一层', title: '下一层' },
    [h('span', { class: 'btn__icon' }, [iconEl('chevron-down', 16)])],
  );
  const zoomIn = h(
    'button',
    { class: 'btn btn--icon', type: 'button', 'aria-label': '放大', title: '放大' },
    [h('span', { class: 'btn__icon' }, [iconEl('zoom-in', 16)])],
  );
  const zoomOut = h(
    'button',
    { class: 'btn btn--icon', type: 'button', 'aria-label': '缩小', title: '缩小' },
    [h('span', { class: 'btn__icon' }, [iconEl('zoom-out', 16)])],
  );
  const cancelBtn = h(
    'button',
    { class: 'btn', type: 'button', disabled: true },
    [h('span', { class: 'btn__icon' }, [iconEl('close', 16)]), '取消本次'],
  );
  const redrawBtn = h(
    'button',
    { class: 'btn', type: 'button', disabled: true, title: '重画选中的测量：产生新版本，旧版保留可回查' },
    [h('span', { class: 'btn__icon' }, [iconEl('redo', 16)]), '重画选中'],
  );
  const copyUidBtn = h(
    'button',
    { class: 'btn btn--icon', type: 'button', 'aria-label': '复制序列 UID', title: '复制序列 UID' },
    [h('span', { class: 'btn__icon' }, [iconEl('copy', 16)])],
  );

  /* --- 工具条 --------------------------------------------------------- */
  const TOOLS: Array<{ id: MeasurementTool | 'pan'; label: string; icon: 'ruler' | 'angle' | 'ellipse' | 'move' }> = [
    { id: 'length', label: '长度测量', icon: 'ruler' },
    { id: 'bidirectional', label: '双向夹角', icon: 'angle' },
    { id: 'elliptical_roi', label: '椭圆 ROI', icon: 'ellipse' },
    { id: 'pan', label: '平移画面', icon: 'move' },
  ];
  const toolButtons = new Map<string, HTMLButtonElement>();
  for (const tool of TOOLS) {
    const button = h(
      'button',
      {
        class: 'tool-btn',
        type: 'button',
        'aria-pressed': tool.id === activeTool ? 'true' : 'false',
        'aria-label': tool.label,
        title: tool.label,
      },
      [iconEl(tool.icon, 20)],
    ) as HTMLButtonElement;
    button.addEventListener('click', () => {
      activeTool = tool.id;
      draft = null;
      redrawTargetId = null;
      syncToolbar();
      draw();
    });
    toolButtons.set(tool.id, button);
    toolbar.append(button);
  }

  /* --- 画布事件 ------------------------------------------------------- */
  canvas.addEventListener('wheel', (event) => {
    event.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const anchor = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    transform = zoomAt(transform, anchor, event.deltaY < 0 ? 1.15 : 1 / 1.15);
    draw();
  });

  canvas.addEventListener('pointerdown', (event) => {
    const rect = canvas.getBoundingClientRect();
    const screen = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    if (activeTool === 'pan' || event.button === 1) {
      panning = true;
      panStart = screen;
      canvas.setPointerCapture?.(event.pointerId);
      return;
    }
    const imagePoint = screenToImage(screen, transform);
    handleToolClick(imagePoint);
  });

  canvas.addEventListener('pointermove', (event) => {
    if (!panning || !panStart) return;
    const rect = canvas.getBoundingClientRect();
    const screen = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    transform = panBy(transform, screen.x - panStart.x, screen.y - panStart.y);
    panStart = screen;
    draw();
  });

  const endPan = (): void => {
    panning = false;
    panStart = null;
  };
  canvas.addEventListener('pointerup', endPan);
  canvas.addEventListener('pointercancel', endPan);
  canvas.addEventListener('pointerleave', endPan);

  canvas.addEventListener('click', (event) => {
    // 点中已有测量 → 选中它（准备重画）。点在空白处不做别的动作。
    const target = event.target as HTMLElement | null;
    const hit = target?.closest('[data-measurement-id]') as HTMLElement | null;
    if (hit?.getAttribute('data-measurement-id')) {
      selectedMeasurementId = hit.getAttribute('data-measurement-id');
      redrawBtn.disabled = false;
      draw();
    }
  });

  canvas.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      draft = null;
      redrawTargetId = null;
      syncToolbar();
      draw();
    }
  });
  canvas.setAttribute('tabindex', '0');

  cancelBtn.addEventListener('click', () => {
    draft = null;
    redrawTargetId = null;
    syncToolbar();
    draw();
  });

  redrawBtn.addEventListener('click', () => {
    const target = measurements.find((item) => item.measurement_id === selectedMeasurementId);
    if (!target) return;
    activeTool = target.tool_name;
    redrawTargetId = target.measurement_id;
    draft = startDraft(target.tool_name);
    syncToolbar();
    draw();
  });

  copyUidBtn.addEventListener('click', () => {
    const uid = frame?.series_instance_uid ?? selectedSeriesUid;
    if (!uid) return;
    void navigator.clipboard?.writeText(uid);
  });

  zoomIn.addEventListener('click', () => {
    transform = zoomAt(transform, { x: canvas.clientWidth / 2, y: canvas.clientHeight / 2 }, 1.25);
    draw();
  });
  zoomOut.addEventListener('click', () => {
    transform = zoomAt(transform, { x: canvas.clientWidth / 2, y: canvas.clientHeight / 2 }, 1 / 1.25);
    draw();
  });

  layerPrev.addEventListener('click', () => void stepLayer(-1));
  layerNext.addEventListener('click', () => void stepLayer(1));
  seriesSelect.addEventListener('change', () => {
    selectedSeriesUid = seriesSelect.value || null;
    selectedFrameNumber = 1;
    void loadFrame();
  });

  /* --- 行为 ----------------------------------------------------------- */

  /** 落一次点：画够点就落库。 */
  function handleToolClick(point: ImagePoint): void {
    if (!frame) return;
    const tool = activeTool === 'pan' ? 'length' : activeTool;
    if (!draft || draft.tool !== tool) {
      draft = startDraft(tool);
    }
    draft = appendDraftPoint(draft, point);
    if (!isDraftComplete(draft)) {
      syncToolbar();
      draw();
      return;
    }
    const finished = draft;
    draft = null;
    inlineError = '';
    inlineAction = '';
    void submitMeasurement(finished);
  }

  /** 提交一次测量：新画走 POST，重画走 PUT。 */
  async function submitMeasurement(finished: ToolDraft): Promise<void> {
    const current = frame;
    if (!current) return;
    const physical = toPhysicalPoints(finished.points, spacing);
    const payload = {
      case_id: options.getCase()?.case_id ?? '',
      tool_name: finished.tool,
      points: physical,
      unit: finished.tool === 'bidirectional' ? '°' : 'mm',
      param_name: finished.tool === 'length' ? '测量长度' : undefined,
      study_instance_uid: current.study_instance_uid,
      reference_series_uid: current.series_instance_uid,
      sop_instance_uid: current.sop_instance_uid,
      frame_number: current.frame_number,
      created_by: options.getActor(),
    };
    const url = redrawTargetId
      ? `/api/v1/measurements/${encodeURIComponent(redrawTargetId)}`
      : '/api/v1/measurements';
    const method = redrawTargetId ? 'PUT' : 'POST';
    redrawTargetId = null;
    try {
      const response = await fetchImpl(url, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        // 提交失败**不遮住影像**：片子还要看，只是这一笔没存上。
        // 所以走「行内提示」而不是整块错态遮罩。
        inlineError = body.error ?? `提交失败（HTTP ${response.status}）`;
        inlineAction = '调整点位后重试，或让信息科看一下接口日志';
      }
    } catch (error) {
      inlineError = error instanceof Error ? error.message : String(error);
      inlineAction = '确认本服务在运行，再重试';
    }
    await loadMeasurements();
    syncToolbar();
    draw();
  }

  /** 取本台次的测量（画回画面 + 支持重画）。 */
  async function loadMeasurements(): Promise<void> {
    const caseId = options.getCase()?.case_id;
    if (!caseId) {
      measurements = [];
      return;
    }
    try {
      const response = await fetchImpl(`/api/v1/measurements?case_id=${encodeURIComponent(caseId)}`, {
        headers: { accept: 'application/json' },
      });
      if (!response.ok) return;
      const payload = (await response.json()) as { measurements?: StoredMeasurement[] };
      measurements = payload.measurements ?? [];
    } catch {
      measurements = [];
    }
  }

  /** 换一层。 */
  async function stepLayer(delta: number): Promise<void> {
    const current = series.find((item) => item.series_instance_uid === selectedSeriesUid);
    if (!current || current.frames.length === 0) return;
    const index = current.frames.findIndex((item) => item.frame_number === selectedFrameNumber);
    const nextIndex = Math.min(
      current.frames.length - 1,
      Math.max(0, (index < 0 ? 0 : index) + delta),
    );
    const next = current.frames[nextIndex];
    if (!next) return;
    selectedFrameNumber = next.frame_number;
    await loadFrame();
  }

  /** 取一层像素与几何事实。 */
  async function loadFrame(): Promise<void> {
    const current = series.find((item) => item.series_instance_uid === selectedSeriesUid);
    const target = current?.frames.find((item) => item.frame_number === selectedFrameNumber);
    if (!current || !target) {
      frame = null;
      bitmap = null;
      draw();
      return;
    }
    status = 'loading';
    loadingContext = 'archive_frame';
    pendingRequestUrl =
      `/api/v1/archive/frame?study=${encodeURIComponent(current.study_instance_uid)}` +
      `&series=${encodeURIComponent(current.series_instance_uid)}` +
      `&sop=${encodeURIComponent(target.sop_instance_uid)}` +
      `&frame=${target.frame_number}`;
    syncToolbar();
    draw();
    try {
      const response = await fetchImpl(pendingRequestUrl, {
        headers: { accept: 'application/json' },
      });
      const payload = (await response.json()) as FramePayload;
      if (!payload.ok) {
        frame = null;
        bitmap = null;
        status = payload.tone === 'neutral' ? 'empty' : 'error';
        statusText = payload.message;
        statusTone = payload.tone;
        statusAction = payload.action;
        statusCode = payload.code ?? '';
        syncToolbar();
        draw();
        return;
      }
      frame = payload;
      const spacingRaw = payload.pixel_spacing;
      spacing =
        spacingRaw && spacingRaw.length >= 2
          ? { row: spacingRaw[0] as number, column: spacingRaw[1] as number }
          : FALLBACK_SPACING;
      const imageWidth = payload.columns ?? 512;
      const imageHeight = payload.rows ?? 512;
      // 画布比例跟影像一致：不按比例拉伸，也不留黑边（黑边会让人以为片子缺了一块）。
      canvas.style.aspectRatio = `${imageWidth} / ${imageHeight}`;
      transform = fitTransform({ width: imageWidth, height: imageHeight }, viewportSize());
      bitmap = await decodeBitmap(payload);
      status = 'ready';
      statusText = payload.degraded ? (payload.note ?? '') : '';
      statusTone = payload.degraded ? 'warning' : 'neutral';
      statusAction = '';
    } catch (error) {
      frame = null;
      bitmap = null;
      status = 'error';
      statusText = error instanceof Error ? error.message : String(error);
      statusTone = 'error';
      statusAction = '确认本服务在运行，再重试';
      statusCode = 'VIEWPORT_FRAME_FETCH_FAILED';
    }
    syncToolbar();
    draw();
  }

  /** 把 base64 像素解成可贴图的位图。 */
  async function decodeBitmap(payload: FramePayload): Promise<unknown> {
    if (!payload.image_base64) return null;
    try {
      const bytes = base64ToBytes(payload.image_base64);
      const blob = new Blob([bytes as unknown as BlobPart], { type: payload.content_type });
      return await createImageBitmap(blob);
    } catch {
      return null;
    }
  }

  /** 画布尺寸（CSS 像素）。 */
  function viewportSize(): { width: number; height: number } {
    return {
      width: canvas.clientWidth || 640,
      height: canvas.clientHeight || 480,
    };
  }

  /** 当前显示的测量（画回画面）。 */
  function overlays(): OverlayMeasurement[] {
    return measurements
      .filter((item) => !item.frame_number || item.frame_number === selectedFrameNumber)
      .map((item) => ({
        measurement_id: item.measurement_id,
        tool: item.tool_name,
        points: toPixelPoints(item.points, spacing),
        active: item.measurement_id === selectedMeasurementId,
      }));
  }

  /** 重画。 */
  function draw(): void {
    // 状态层先画：画布拿不到 2D 上下文时（极老的环境），
    // 术者至少还能看到「在加载 / 没片子 / 出错了」，而不是一片空白。
    syncStateLayer();
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const ratio = window.devicePixelRatio || 1;
    const size = viewportSize();
    if (canvas.width !== Math.round(size.width * ratio) || canvas.height !== Math.round(size.height * ratio)) {
      canvas.width = Math.round(size.width * ratio);
      canvas.height = Math.round(size.height * ratio);
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

    renderViewport({
      ctx: ctx as unknown as Parameters<typeof renderViewport>[0]['ctx'],
      viewport: size,
      image: {
        width: frame?.columns ?? size.width,
        height: frame?.rows ?? size.height,
      },
      transform,
      theme: readTheme(),
      imageBitmap: bitmap,
      measurements: overlays(),
      draft,
      spacing,
    });

    // 层号与序列 UID：常驻角标，可复制。
    const uid = frame?.series_instance_uid ?? selectedSeriesUid ?? '';
    badge.textContent = frame
      ? `层 ${frame.frame_number} · 序列 ${uid}`
      : '尚未载入归档影像';
    layerLabel.textContent = frame ? `层 ${frame.frame_number}` : '层 —';

    // 实时读数：跟着当前工具走。
    const live = draft ? computeReadout(draft.tool, draft.points, spacing) : null;
    if (live) {
      readout.hidden = false;
      readout.textContent = live.text;
    } else {
      readout.hidden = true;
      readout.textContent = '';
    }
    hint.textContent = draftHint();
  }

  /** 提示文案：告诉术者此刻该做什么。 */
  function draftHint(): string {
    if (status === 'loading') return '正在取回归档像素…';
    if (status === 'error') return statusText;
    if (status === 'empty') return statusText;
    if (inlineError !== '') return `${inlineError}（${inlineAction}）`;
    if (!frame) return '';
    if (draft) {
      const need = draft.tool === 'bidirectional' ? 4 : 2;
      const remaining = need - draft.points.length;
      if (remaining > 0) {
        return draft.tool === 'bidirectional'
          ? `双向夹角还需 ${remaining} 个点（两组线段各两个点）`
          : `还需 ${remaining} 个点`;
      }
      return '测量完成，正在落库…';
    }
    if (statusText) return statusText;
    return activeTool === 'pan' ? '拖动画面平移；滚轮缩放' : '在影像上点选开始测量';
  }

  /** 同步工具条与按钮状态。 */
  function syncToolbar(): void {
    for (const [id, button] of toolButtons) {
      button.setAttribute('aria-pressed', id === activeTool ? 'true' : 'false');
    }
    cancelBtn.disabled = draft === null;
    redrawBtn.disabled = selectedMeasurementId === null;
    seriesSelect.disabled = series.length === 0;
  }

  /**
   * 同步状态层（加载 / 空 / 错）。
   *
   * 四种状态各自的样子是**固定**的：
   * - 加载：骨架屏 + 一句「正在做什么」+ 一行可复制的请求串；
   * - 空（没选台次）：告诉术者下一步去哪儿点；
   * - 空（这台没片子）：告诉术者可能是检查还没归档；
   * - 错：错误码 + 降级说明 + 已发生的动作（三段，少一段就会误判成整机坏了）。
   */
  function syncStateLayer(): void {
    stateLayer.textContent = '';
    if (status === 'ready') {
      stateLayer.hidden = true;
      stateLayer.setAttribute('data-state', 'none');
      return;
    }
    stateLayer.hidden = false;

    if (status === 'loading') {
      stateLayer.setAttribute('data-state', 'loading');
      stateLayer.append(
        renderLoadingState(loadingContext, pendingRequestUrl, {
          onCopy: (text) => {
            void navigator.clipboard?.writeText(text);
          },
        }),
      );
      return;
    }

    if (status === 'idle') {
      stateLayer.setAttribute('data-state', 'empty');
      stateLayer.append(renderEmptyState('no_case_selected'));
      return;
    }

    if (status === 'empty') {
      stateLayer.setAttribute('data-state', 'empty');
      stateLayer.append(
        renderEmptyState('no_archive_series', {
          hint: statusText === '' ? undefined : statusText,
          action: statusAction === '' ? undefined : statusAction,
        }),
      );
      return;
    }

    // 错态：三段式。
    stateLayer.setAttribute('data-state', 'error');
    stateLayer.append(
      renderErrorBlock({
        code: statusCode === '' ? 'VIEWPORT_FETCH_FAILED' : statusCode,
        degradation: statusText === '' ? '取归档影像失败。' : statusText,
        happened: happenedText(statusScope),
        next: statusAction,
      }),
    );
  }

  /** 渲染面板头（序列选择、层步进、缩放、测量动作）。 */
  function renderHead(): void {
    const currentCase = options.getCase();
    head.textContent = '';
    head.append(
      h('span', { class: 'panel__title', text: '归档影像视口' }),
      h('span', {
        class: 'panel__count',
        text: currentCase ? `${currentCase.case_id} · ${currentCase.body_part ?? ''}` : '未选台次',
      }),
      h('span', { class: 'panel__spacer' }),
      seriesSelect,
      h('span', { class: 'viewport__nav' }, [layerPrev, layerLabel, layerNext]),
      zoomOut,
      zoomIn,
      // 测量动作成一组：换行时整组落到第二行右侧，不会散成一地。
      h('span', { class: 'viewport__actions' }, [redrawBtn, cancelBtn, copyUidBtn]),
    );
    seriesSelect.textContent = '';
    if (series.length === 0) {
      seriesSelect.append(h('option', { value: '', text: '暂无序列' }));
    } else {
      for (const item of series) {
        const option = h('option', {
          value: item.series_instance_uid,
          text: `${item.modality ?? 'IMG'} · ${item.series_description ?? '未命名序列'}${
            item.usable ? '' : '（不可用）'
          }`,
        });
        seriesSelect.append(option);
      }
      seriesSelect.value = selectedSeriesUid ?? '';
    }
  }

  /** 取序列清单。 */
  async function loadSeries(): Promise<void> {
    const currentCase = options.getCase();
    if (!currentCase) {
      series = [];
      selectedSeriesUid = null;
      frame = null;
      bitmap = null;
      status = 'idle';
      renderHead();
      draw();
      return;
    }
    status = 'loading';
    loadingContext = 'archive_series';
    pendingRequestUrl =
      `/api/v1/archive/series?encounter_no=${encodeURIComponent(currentCase.encounter_no)}` +
      `&case_id=${encodeURIComponent(currentCase.case_id)}`;
    renderHead();
    draw();
    try {
      const response = await fetchImpl(pendingRequestUrl, {
        headers: { accept: 'application/json' },
      });
      const payload = (await response.json()) as SeriesPayload;
      series = payload.series ?? [];
      const usable = series.find((item) => item.usable) ?? series[0] ?? null;
      selectedSeriesUid = usable?.series_instance_uid ?? null;
      selectedFrameNumber = usable?.frames[0]?.frame_number ?? 1;
      if (!payload.ok || !usable) {
        status = payload.tone === 'neutral' ? 'empty' : 'error';
        statusText = payload.message;
        statusTone = payload.tone;
        statusAction = payload.action;
        statusCode = payload.code ?? '';
        statusScope = payload.scope ?? 'this_case';
        frame = null;
        bitmap = null;
      }
      await loadMeasurements();
      renderHead();
      await loadFrame();
    } catch (error) {
      status = 'error';
      statusText = error instanceof Error ? error.message : String(error);
      statusTone = 'error';
      statusAction = '确认本服务在运行，再重试';
      statusCode = 'VIEWPORT_SERIES_FETCH_FAILED';
      statusScope = 'this_case';
      renderHead();
      draw();
    }
  }

  /** 重新载入（台次切换后）。 */
  async function refresh(): Promise<void> {
    selectedMeasurementId = null;
    redrawTargetId = null;
    draft = null;
    await loadSeries();
  }

  /**
   * 定位到指定序列的指定层。
   *
   * 序列级条目没有层号 → 定位到该序列的第一层，并说清精度降级（由调用方提示）。
   * 序列不在当前归档清单里 → 返回 false，让调用方给出明确说明。
   */
  async function gotoLayer(target: {
    seriesUid: string;
    frameNumber: number | null;
    measurementId?: string;
  }): Promise<boolean> {
    const found = series.find((item) => item.series_instance_uid === target.seriesUid);
    if (!found) {
      return false;
    }
    selectedSeriesUid = target.seriesUid;
    const wanted =
      target.frameNumber !== null && target.frameNumber !== undefined
        ? found.frames.find((item) => item.frame_number === target.frameNumber)
        : undefined;
    selectedFrameNumber = wanted?.frame_number ?? found.frames[0]?.frame_number ?? 1;
    selectedMeasurementId = target.measurementId ?? null;
    redrawTargetId = null;
    draft = null;
    renderHead();
    syncToolbar();
    await loadFrame();
    return true;
  }

  body.append(stage);
  renderHead();
  syncToolbar();
  draw();

  void refresh();

  return { element: panel, refresh: () => void refresh(), gotoLayer };
}
