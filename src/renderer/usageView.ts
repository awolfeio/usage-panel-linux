import { ConnStatus, ProviderId, UsageSnapshot, UsageWindow } from '../core/models';
import { PollingPolicy } from '../core/pollingPolicy';
import { MeterSummary } from '../core/rendering/meterSummary';
import { ResetDisplay } from '../core/rendering/resetDisplay';
import { ResetTiming, ResetUrgency } from '../core/rendering/resetUrgency';
import type { PanelPayload, ProviderViewItem } from '../main/preload';
import { UsageFormat } from './format';

const CHEVRON_SVG = `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 10.5 8 6l4.5 4.5"/></svg>`;

function splitPoolLabel(label: string): { pool: string; window: string } {
  const space = label.lastIndexOf(' ');
  if (space <= 0) {
    return { pool: label, window: label };
  }
  const win = label.slice(space + 1);
  return {
    pool: label.slice(0, space),
    window: win.charAt(0).toUpperCase() + win.slice(1),
  };
}

function urgencyClass(window: UsageWindow, nowMs: number): string {
  if (!window.resetsAt) return '';
  const leftMs = Date.parse(window.resetsAt) - nowMs;
  const urgency = ResetTiming.urgency(window.kind, leftMs);
  if (urgency === ResetUrgency.Imminent) return 'reset-imminent';
  if (urgency === ResetUrgency.Soon) return 'reset-soon';
  return '';
}

function buildBarRow(
  id: ProviderId,
  window: UsageWindow,
  nowMs: number,
  dimmed: boolean,
  brief: boolean,
  labelOverride?: string,
  prevWidth?: number,
): { el: HTMLDivElement; key: string; targetPct: number } {
  const key = `${id}|${window.label}`;
  const pct = Math.min(100, Math.max(0, window.usedPercent));
  const targetPct = pct <= 0 ? 0 : Math.max(2, pct); // visible nub for tiny values

  const row = document.createElement('div');
  row.className = dimmed ? 'bar-row is-dimmed' : 'bar-row';

  const top = document.createElement('div');
  top.className = 'bar-top';

  const labelEl = document.createElement('span');
  labelEl.className = 'bar-label';
  labelEl.textContent = labelOverride ?? window.label;

  const valEl = document.createElement('span');
  valEl.className = 'bar-value';
  valEl.textContent = UsageFormat.percent(window.usedPercent);

  top.append(labelEl, valEl);

  const track = document.createElement('div');
  track.className = 'bar-track';

  const fill = document.createElement('div');
  fill.className = 'bar-fill';
  fill.style.backgroundColor = UsageFormat.barColor(id, window.usedPercent);
  fill.style.width = `${prevWidth ?? targetPct}%`;
  track.append(fill);

  if (prevWidth !== undefined && Math.abs(prevWidth - targetPct) > 0.2) {
    requestAnimationFrame(() => {
      fill.style.width = `${targetPct}%`;
    });
  }

  const meta = document.createElement('div');
  meta.className = 'bar-meta';

  const resetText = ResetDisplay.describe(window, nowMs, UsageFormat.name(id), brief);
  const spendText = window.spendUsd !== null ? `$${window.spendUsd.toFixed(2)} spent` : '';

  if (resetText.length > 0 || spendText.length > 0) {
    const resetEl = document.createElement('span');
    resetEl.className = urgencyClass(window, nowMs);
    resetEl.textContent = resetText;
    meta.append(resetEl);

    if (spendText.length > 0) {
      const spendEl = document.createElement('span');
      spendEl.className = 'bar-spend';
      spendEl.textContent = spendText;
      meta.append(spendEl);
    }
  }

  row.append(top, track, meta);
  return { el: row, key, targetPct };
}

function buildSlimMeter(
  id: ProviderId,
  window: UsageWindow,
  status: ConnStatus,
  nowMs: number,
): { bar: HTMLDivElement; tag: HTMLSpanElement } {
  const pct = Math.min(100, Math.max(0, window.usedPercent));
  const bar = document.createElement('div');
  bar.className = 'slim-bar-track';

  if (pct > 0) {
    const fill = document.createElement('div');
    fill.className = 'slim-bar-fill';
    fill.style.width = `${Math.max(4, pct)}%`;
    fill.style.backgroundColor = UsageFormat.barColor(id, pct);
    bar.append(fill);
  }

  const tag = document.createElement('span');
  tag.className = 'slim-tag';

  const kindEl = document.createElement('span');
  const uClass = status === ConnStatus.NeedsReconnect ? 'is-expired' : urgencyClass(window, nowMs);
  kindEl.className = `slim-tag-kind ${uClass}`.trim();
  kindEl.textContent = status === ConnStatus.NeedsReconnect ? 'sign-in expired ' : `${MeterSummary.tag(window)} `;

  const pctEl = document.createElement('span');
  pctEl.className = 'slim-tag-pct';
  pctEl.textContent = UsageFormat.percent(window.usedPercent);

  tag.append(kindEl, pctEl);
  const resetText = ResetDisplay.describe(window, nowMs, UsageFormat.name(id), true);
  tag.title = `${window.label}: ${UsageFormat.percent(window.usedPercent)} used${resetText ? ` · ${resetText}` : ''}`;

  return { bar, tag };
}

export interface UsageViewCallbacks {
  onOpenSettings: () => void;
  onToggleCollapse: (id: ProviderId) => void;
  onMoveProvider: (id: ProviderId, visibleIndex: number) => void;
  onRendered: () => void;
}

export class UsageView {
  private readonly container: HTMLElement;
  private readonly callbacks: UsageViewCallbacks;
  private readonly lastWidths = new Map<string, number>();
  private payload: PanelPayload | null = null;
  private sectionEls: Array<{ id: ProviderId; el: HTMLElement }> = [];
  private separatorEls: HTMLElement[] = [];

  constructor(container: HTMLElement, callbacks: UsageViewCallbacks) {
    this.container = container;
    this.callbacks = callbacks;
  }

  render(payload: PanelPayload): void {
    this.payload = payload;
    this.container.innerHTML = '';
    this.sectionEls = [];
    this.separatorEls = [];

    const nowMs = Date.now();
    const connected = payload.providers.filter((p) => p.isConnected);

    if (connected.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';

      const title = document.createElement('div');
      title.className = 'empty-title';
      title.textContent = 'UsagePanel';

      const desc = document.createElement('p');
      desc.className = 'empty-desc';
      desc.textContent = 'Connect Claude, ChatGPT, Cursor or Google AI to see your limits here.';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'accent-btn';
      btn.textContent = 'Connect an account';
      btn.addEventListener('click', () => this.callbacks.onOpenSettings());

      empty.append(title, desc, btn);
      this.container.append(empty);
      this.callbacks.onRendered();
      return;
    }

    connected.forEach((item, index) => {
      if (index > 0) {
        const sep = document.createElement('div');
        sep.className = 'section-separator';
        this.separatorEls.push(sep);
        this.container.append(sep);
      }

      const section = this.buildSection(item, nowMs, index === 0, connected.length);
      this.sectionEls.push({ id: item.id, el: section });
      this.container.append(section);
    });

    this.callbacks.onRendered();
  }

  rerenderLocal(): void {
    if (this.payload) {
      this.render(this.payload);
    }
  }

  private buildSection(
    item: ProviderViewItem,
    nowMs: number,
    first: boolean,
    totalCount: number,
  ): HTMLElement {
    const section = document.createElement('div');
    section.className = 'provider-section';

    const effectiveSnap = item.snapshot
      ? ResetDisplay.effectiveSnapshot(item.snapshot, nowMs)
      : null;

    const collapsed = item.isCollapsed && effectiveSnap !== null && effectiveSnap.windows.length > 0;
    const reservePx = 32 + (first ? 64 : 0);

    // 6-dot reorder grip in left gutter
    const grip = document.createElement('button');
    grip.type = 'button';
    grip.className = 'grip-handle';
    grip.title = 'Drag to reorder';
    grip.setAttribute('aria-label', `Drag to reorder ${item.displayName}`);
    const dots = document.createElement('span');
    dots.className = 'grip-dots';
    for (let i = 0; i < 6; i++) {
      dots.append(document.createElement('span'));
    }
    grip.append(dots);

    if (totalCount > 1) {
      grip.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        this.startReorder(item.id, e.clientY);
      });
      section.addEventListener('mousemove', (e) => {
        const rect = section.getBoundingClientRect();
        const overTitle = e.clientY - rect.top <= 30;
        grip.classList.toggle('visible', overTitle);
      });
      section.addEventListener('mouseleave', () => {
        grip.classList.remove('visible');
      });
    }

    // Alt+Up / Alt+Down keyboard reorder
    section.addEventListener('keydown', (e) => {
      if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        const idx = this.sectionEls.findIndex((s) => s.id === item.id);
        const target = idx + (e.key === 'ArrowUp' ? -1 : 1);
        if (target >= 0 && target < this.sectionEls.length) {
          this.callbacks.onMoveProvider(item.id, target);
        }
        e.preventDefault();
      }
    });

    // Collapse chevron button
    const chevron = document.createElement('button');
    chevron.type = 'button';
    chevron.className = `icon-btn section-chevron${collapsed ? ' is-collapsed' : ''}`;
    chevron.style.right = first ? '64px' : '0px';
    chevron.innerHTML = CHEVRON_SVG;
    chevron.title = collapsed ? 'Expand' : 'Collapse';
    chevron.setAttribute('aria-label', collapsed ? 'Expand' : 'Collapse');
    chevron.addEventListener('click', (e) => {
      e.stopPropagation();
      this.callbacks.onToggleCollapse(item.id);
    });

    const body = collapsed
      ? this.buildSlimSection(item.id, effectiveSnap!, nowMs, reservePx)
      : this.buildFullBlock(item, effectiveSnap, nowMs, reservePx);

    section.append(grip, chevron, body);
    return section;
  }

  private buildSlimSection(
    id: ProviderId,
    snapshot: UsageSnapshot,
    nowMs: number,
    reservePx: number,
  ): HTMLElement {
    const pools = snapshot.windows.length >= 4 ? MeterSummary.byPool(snapshot.windows) : [];

    const row = document.createElement('div');
    row.className = 'slim-row';
    row.style.paddingRight = `${reservePx}px`;

    const titleGroup = document.createElement('div');
    titleGroup.className = 'provider-title-group';
    const dot = document.createElement('span');
    dot.className = 'brand-dot';
    dot.style.backgroundColor = UsageFormat.brand(id);
    const name = document.createElement('span');
    name.className = 'provider-name';
    name.textContent = UsageFormat.name(id);
    titleGroup.append(dot, name);
    row.append(titleGroup);

    if (pools.length < 2) {
      const worst = MeterSummary.mostConstrained(snapshot.windows)!;
      const { bar, tag } = buildSlimMeter(id, worst, snapshot.status, nowMs);
      row.append(bar, tag);
      return row;
    }

    const wrapper = document.createElement('div');
    wrapper.className = 'slim-section';
    wrapper.append(row);

    for (let i = 0; i < pools.length; i += 2) {
      const chunk = pools.slice(i, i + 2);
      if (chunk.length === 1) {
        wrapper.append(this.buildSlimPoolItem(id, chunk[0], snapshot.status, nowMs));
      } else {
        const pair = document.createElement('div');
        pair.className = 'slim-pool-pair';
        pair.append(
          this.buildSlimPoolItem(id, chunk[0], snapshot.status, nowMs),
          this.buildSlimPoolItem(id, chunk[1], snapshot.status, nowMs),
        );
        wrapper.append(pair);
      }
    }

    return wrapper;
  }

  private buildSlimPoolItem(
    id: ProviderId,
    entry: { pool: string; window: UsageWindow },
    status: ConnStatus,
    nowMs: number,
  ): HTMLElement {
    const item = document.createElement('div');
    item.className = 'slim-pool-item';
    const label = document.createElement('span');
    label.className = 'slim-pool-label';
    label.textContent = entry.pool;
    const { bar, tag } = buildSlimMeter(id, entry.window, status, nowMs);
    item.append(label, bar, tag);
    return item;
  }

  private buildFullBlock(
    item: ProviderViewItem,
    snapshot: UsageSnapshot | null,
    nowMs: number,
    reservePx: number,
  ): HTMLElement {
    const block = document.createElement('div');
    block.className = 'provider-block';

    // Header
    const header = document.createElement('div');
    header.className = 'provider-header';
    header.style.paddingRight = `${reservePx}px`;

    const titleGroup = document.createElement('div');
    titleGroup.className = 'provider-title-group';
    const dot = document.createElement('span');
    dot.className = 'brand-dot';
    dot.style.backgroundColor = UsageFormat.brand(item.id);
    const name = document.createElement('span');
    name.className = 'provider-name';
    name.textContent = UsageFormat.name(item.id);
    titleGroup.append(dot, name);
    header.append(titleGroup);

    if (snapshot?.plan) {
      const pill = document.createElement('span');
      pill.className = 'plan-pill';
      pill.style.backgroundColor = UsageFormat.brandSoft(item.id);
      pill.textContent = snapshot.plan;
      header.append(pill);
    }

    const spacer = document.createElement('div');
    spacer.className = 'header-spacer';
    header.append(spacer);

    const sourceNote = this.buildSourceNote(item, snapshot, nowMs);
    const statusEl = sourceNote ? null : this.buildStatus(item, snapshot, nowMs);
    if (statusEl) {
      header.append(statusEl);
    }

    block.append(header);
    if (sourceNote) {
      block.append(sourceNote);
    }

    if (!snapshot) {
      const loading = document.createElement('div');
      loading.className = 'loading-text';
      loading.textContent = 'Loading…';
      block.append(loading);
      return block;
    }

    const dimmed = snapshot.status === ConnStatus.NeedsReconnect;

    if (snapshot.windows.length >= 4) {
      // Multi-pool (e.g. Google AI Gemini & Claude/GPT): 2-column grid per pool
      const groups = new Map<string, UsageWindow[]>();
      for (const w of snapshot.windows) {
        const pool = splitPoolLabel(w.label).pool;
        const list = groups.get(pool);
        if (list) list.push(w);
        else groups.set(pool, [w]);
      }

      for (const [poolName, windows] of groups.entries()) {
        const groupEl = document.createElement('div');
        groupEl.className = 'pool-group';

        const caption = document.createElement('div');
        caption.className = 'pool-caption';
        caption.textContent = poolName;
        groupEl.append(caption);

        const slice = windows.slice(0, 2);
        if (slice.length === 1) {
          const w = slice[0];
          const built = buildBarRow(
            item.id,
            w,
            nowMs,
            dimmed,
            false,
            splitPoolLabel(w.label).window,
            this.lastWidths.get(`${item.id}|${w.label}`),
          );
          this.lastWidths.set(built.key, built.targetPct);
          groupEl.append(built.el);
        } else {
          const pair = document.createElement('div');
          pair.className = 'pool-pair';
          for (const w of slice) {
            const built = buildBarRow(
              item.id,
              w,
              nowMs,
              dimmed,
              true,
              splitPoolLabel(w.label).window,
              this.lastWidths.get(`${item.id}|${w.label}`),
            );
            this.lastWidths.set(built.key, built.targetPct);
            pair.append(built.el);
          }
          groupEl.append(pair);
        }
        block.append(groupEl);
      }

      return block;
    }

    for (const w of snapshot.windows) {
      const built = buildBarRow(
        item.id,
        w,
        nowMs,
        dimmed,
        false,
        undefined,
        this.lastWidths.get(`${item.id}|${w.label}`),
      );
      this.lastWidths.set(built.key, built.targetPct);
      block.append(built.el);
    }

    return block;
  }

  private buildSourceNote(
    item: ProviderViewItem,
    snapshot: UsageSnapshot | null,
    nowMs: number,
  ): HTMLElement | null {
    if (!snapshot || !item.sourceNotRunning) return null;
    const ageMs = nowMs - Date.parse(snapshot.fetchedAt);
    if (ageMs <= PollingPolicy.intervalMs(item.id)) return null;

    const note = document.createElement('div');
    note.className = 'source-note';
    note.title = `Last updated ${UsageFormat.ago(ageMs)}`;

    const dot = document.createElement('span');
    dot.className = 'amber-dot';
    const text = document.createElement('span');
    text.textContent = item.lastError ?? 'Not running';
    note.append(dot, text);
    return note;
  }

  private buildStatus(
    item: ProviderViewItem,
    snapshot: UsageSnapshot | null,
    nowMs: number,
  ): HTMLElement | null {
    if (!snapshot) return null;

    if (snapshot.status === ConnStatus.NeedsReconnect) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'text-link is-amber';
      btn.textContent = 'Reconnect';
      btn.title = `${UsageFormat.name(item.id)} sign-in expired. Open Settings to reconnect.`;
      btn.addEventListener('click', () => this.callbacks.onOpenSettings());
      return btn;
    }

    const ageMs = nowMs - Date.parse(snapshot.fetchedAt);
    const warn = snapshot.status === ConnStatus.DataUnavailable || PollingPolicy.isStale(snapshot, nowMs);
    if (!warn && ageMs < PollingPolicy.intervalMs(item.id) + 120_000) {
      return null;
    }

    const badge = document.createElement('span');
    badge.className = 'status-badge';
    badge.title =
      item.lastError ??
      (warn
        ? "Couldn't refresh; showing the last numbers."
        : 'Showing the last numbers; will retry shortly.');

    if (warn) {
      const dot = document.createElement('span');
      dot.className = 'amber-dot';
      badge.append(dot);
    }

    const text = document.createElement('span');
    text.textContent = `Updated ${UsageFormat.ago(ageMs)}`;
    badge.append(text);
    return badge;
  }

  private startReorder(id: ProviderId, startY: number): void {
    const index = this.sectionEls.findIndex((s) => s.id === id);
    if (index < 0) return;

    const containerRect = this.container.getBoundingClientRect();
    const tops = this.sectionEls.map((s) => s.el.getBoundingClientRect().top - containerRect.top);
    const heights = this.sectionEls.map((s) => s.el.getBoundingClientRect().height);
    const sectionGap = 29; // 14 + 1 + 14

    let moved = false;
    let target = index;

    const onMove = (e: PointerEvent) => {
      const dyRaw = e.clientY - startY;
      if (!moved) {
        if (Math.abs(dyRaw) < 3) return;
        moved = true;
        this.sectionEls[index].el.classList.add('is-dragging');
        this.separatorEls.forEach((s) => {
          s.style.opacity = '0';
        });
      }

      const top = tops[index];
      const height = heights[index];
      const dy = Math.min(Math.max(dyRaw, -top), Math.max(0, containerRect.height - (top + height)));
      this.sectionEls[index].el.style.transform = `translateY(${dy}px)`;

      const center = top + height / 2 + dy;
      let nextTarget = 0;
      for (let i = 0; i < this.sectionEls.length; i++) {
        if (i !== index && tops[i] + heights[i] / 2 < center) {
          nextTarget++;
        }
      }

      if (nextTarget === target) return;
      target = nextTarget;

      const order = this.sectionEls.map((_, i) => i).filter((i) => i !== index);
      order.splice(target, 0, index);
      let y = 0;
      for (const i of order) {
        if (i !== index) {
          this.sectionEls[i].el.style.transform = `translateY(${y - tops[i]}px)`;
        }
        y += heights[i] + sectionGap;
      }
    };

    const cleanup = (commit: boolean) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('keydown', onKey);

      if (moved && commit && target !== index) {
        this.callbacks.onMoveProvider(id, target);
        return;
      }

      this.sectionEls[index].el.classList.remove('is-dragging');
      this.sectionEls.forEach((s) => {
        s.el.style.transform = '';
      });
      this.separatorEls.forEach((s) => {
        s.style.opacity = '1';
      });
    };

    const onUp = () => cleanup(true);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        cleanup(false);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('keydown', onKey);
  }
}
