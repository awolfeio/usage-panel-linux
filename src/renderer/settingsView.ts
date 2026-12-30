import { ConnectMode, ConnStatus, ProviderId } from '../core/models';
import { PollingPolicy } from '../core/pollingPolicy';
import type { ThemeChoice } from '../core/stateStore';
import type { PanelPayload, ProviderViewItem } from '../main/preload';
import { UsageFormat } from './format';

const THEMES: readonly ThemeChoice[] = ['System', 'Light', 'Dark'];

function localSourceName(id: ProviderId): string {
  switch (id) {
    case ProviderId.Cursor:
      return 'the Cursor app';
    case ProviderId.Google:
      return 'Antigravity';
    default:
      return 'the Codex CLI';
  }
}

export interface SettingsViewCallbacks {
  onConnect: (id: ProviderId, mode: ConnectMode) => Promise<{ ok: boolean; error?: string }>;
  onUnlink: (id: ProviderId) => Promise<void>;
  onSetTheme: (theme: ThemeChoice) => void;
  onSetOpacity: (opacity: number) => void;
  onSetWidgetVisible: (visible: boolean) => void;
  onSetAutostart: (enabled: boolean) => Promise<{ ok: boolean; enabled: boolean; error?: string }>;
  onOpenExternal: (url: string) => void;
  onRendered: () => void;
}

export class SettingsView {
  private readonly container: HTMLElement;
  private readonly callbacks: SettingsViewCallbacks;
  private activeTab: 'connections' | 'appearance' = 'connections';
  private busy = new Set<ProviderId>();
  private confirmingUnlink: ProviderId | null = null;
  private errorMessage: string | null = null;
  private payload: PanelPayload | null = null;

  constructor(container: HTMLElement, callbacks: SettingsViewCallbacks) {
    this.container = container;
    this.callbacks = callbacks;
  }

  reset(appearance = false): void {
    this.confirmingUnlink = null;
    this.errorMessage = null;
    this.activeTab = appearance ? 'appearance' : 'connections';
    if (this.payload) {
      this.render(this.payload);
    }
  }

  render(payload: PanelPayload): void {
    this.payload = payload;
    this.container.innerHTML = '';

    // Tabs: Connections | Appearance
    const tabs = this.buildSegmented(
      ['Connections', 'Appearance'],
      this.activeTab === 'appearance' ? 1 : 0,
      (idx) => {
        this.activeTab = idx === 1 ? 'appearance' : 'connections';
        this.render(payload);
      },
    );
    this.container.append(tabs);

    if (this.activeTab === 'appearance') {
      this.container.append(this.buildAppearance(payload));
    } else {
      this.container.append(this.buildConnections(payload));
    }

    this.callbacks.onRendered();
  }

  private buildSegmented(
    options: readonly string[],
    selectedIndex: number,
    onSelect: (index: number) => void,
  ): HTMLElement {
    const el = document.createElement('div');
    el.className = 'segmented';
    options.forEach((opt, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `segmented-btn${i === selectedIndex ? ' is-selected' : ''}`;
      btn.textContent = opt;
      btn.addEventListener('click', () => {
        if (i !== selectedIndex) {
          onSelect(i);
        }
      });
      el.append(btn);
    });
    return el;
  }

  private buildConnections(payload: PanelPayload): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'connections-list';

    if (this.errorMessage) {
      const banner = document.createElement('div');
      banner.className = 'error-banner';
      const msg = document.createElement('span');
      msg.textContent = this.errorMessage;
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'error-close';
      close.textContent = '×';
      close.setAttribute('aria-label', 'Dismiss error');
      close.addEventListener('click', () => {
        this.errorMessage = null;
        this.render(payload);
      });
      banner.append(msg, close);
      wrap.append(banner);
    }

    payload.providers.forEach((provider, i) => {
      if (i > 0) {
        const sep = document.createElement('div');
        sep.className = 'conn-separator';
        wrap.append(sep);
      }
      wrap.append(this.buildConnectionRow(provider, payload));
    });

    const footnote = document.createElement('div');
    footnote.className = 'conn-footnote';
    const mins = Math.round(PollingPolicy.intervalMs(ProviderId.Claude) / 60_000);
    footnote.textContent = `Refreshes every ${mins} min and pauses while your PC is locked or asleep.`;
    wrap.append(footnote);

    return wrap;
  }

  private buildConnectionRow(provider: ProviderViewItem, payload: PanelPayload): HTMLElement {
    const row = document.createElement('div');
    row.className = 'conn-row';

    const dot = document.createElement('span');
    dot.className = 'brand-dot';
    dot.style.backgroundColor = UsageFormat.brand(provider.id);

    const title = document.createElement('div');
    title.className = 'conn-title';
    const name = document.createElement('span');
    name.className = 'provider-name';
    name.textContent = provider.displayName;
    title.append(name);

    if (provider.isConnected && provider.snapshot?.plan) {
      const pill = document.createElement('span');
      pill.className = 'plan-pill';
      pill.style.backgroundColor = UsageFormat.brandSoft(provider.id);
      pill.textContent = provider.snapshot.plan;
      title.append(pill);
    }

    const detail = document.createElement('div');
    detail.className = 'conn-detail';

    const actionWrap = document.createElement('div');
    actionWrap.className = 'conn-action';

    if (this.busy.has(provider.id)) {
      const spinner = document.createElement('div');
      spinner.className = 'spinner';
      actionWrap.append(spinner);

      const note = document.createElement('span');
      note.className = 'conn-muted';
      note.textContent = 'Finish signing in in the window that opened.';
      detail.append(note);
    } else if (!provider.isConnected) {
      if (provider.supportsWebLogin) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'action-btn';
        btn.style.backgroundColor = UsageFormat.brand(provider.id);
        btn.textContent = 'Connect';
        btn.addEventListener('click', () => void this.doConnect(provider.id, ConnectMode.WebLogin));
        actionWrap.append(btn);

        const notConn = document.createElement('span');
        notConn.className = 'conn-muted';
        notConn.textContent = 'Not connected';
        detail.append(notConn);

        if (provider.hasLocalSignIn) {
          const localLink = document.createElement('button');
          localLink.type = 'button';
          localLink.className = 'text-link';
          localLink.textContent = 'Use sign-in on this PC';
          localLink.title = `Reuse the sign-in from ${localSourceName(provider.id)} on this machine.`;
          localLink.addEventListener('click', () =>
            void this.doConnect(provider.id, ConnectMode.ImportLocal),
          );
          detail.append(localLink);
        }
      } else if (provider.hasLocalSignIn) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'action-btn';
        btn.style.backgroundColor = UsageFormat.brand(provider.id);
        btn.textContent = 'Connect';
        btn.addEventListener('click', () => void this.doConnect(provider.id, ConnectMode.ImportLocal));
        actionWrap.append(btn);

        const note = document.createElement('span');
        note.className = 'conn-muted';
        note.textContent = `Uses ${localSourceName(provider.id)} on this PC`;
        note.title = 'Usage refreshes while Antigravity is open (or via agy CLI).';
        detail.append(note);
      } else {
        const note = document.createElement('span');
        note.className = 'conn-muted';
        note.textContent = 'Requires Antigravity on this PC';
        detail.append(note);

        const dl = document.createElement('button');
        dl.type = 'button';
        dl.className = 'text-link';
        dl.textContent = 'Get Antigravity';
        dl.addEventListener('click', () => this.callbacks.onOpenExternal(payload.googleDownloadUrl));
        detail.append(dl);
      }
    } else if (this.confirmingUnlink === provider.id) {
      const prompt = document.createElement('span');
      prompt.className = 'conn-muted';
      prompt.textContent = `Unlink ${provider.displayName}?`;

      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'text-link';
      cancel.textContent = 'Cancel';
      cancel.addEventListener('click', () => {
        this.confirmingUnlink = null;
        this.render(payload);
      });

      const confirm = document.createElement('button');
      confirm.type = 'button';
      confirm.className = 'text-link is-red';
      confirm.textContent = 'Unlink';
      confirm.addEventListener('click', () => {
        this.confirmingUnlink = null;
        void this.callbacks.onUnlink(provider.id);
      });

      detail.append(prompt, cancel, confirm);
    } else {
      const status = provider.snapshot?.status ?? ConnStatus.Active;
      if (status === ConnStatus.NeedsReconnect) {
        const expired = document.createElement('span');
        expired.className = 'conn-muted';
        expired.textContent = 'Sign-in expired';
        const reconnect = document.createElement('button');
        reconnect.type = 'button';
        reconnect.className = 'text-link is-amber';
        reconnect.textContent = 'Reconnect';
        reconnect.addEventListener('click', () =>
          void this.doConnect(
            provider.id,
            provider.supportsWebLogin ? ConnectMode.WebLogin : ConnectMode.ImportLocal,
          ),
        );
        detail.append(expired, reconnect);
      } else {
        const parts = [
          status === ConnStatus.Active ? 'Active' : 'Usage unavailable',
          provider.snapshot?.account,
        ].filter((s): s is string => Boolean(s && s.length > 0));
        const text = parts.join(' · ');
        const line = document.createElement('span');
        line.className = 'conn-muted';
        line.textContent = text;
        line.title = text;
        detail.append(line);
      }

      const unlink = document.createElement('button');
      unlink.type = 'button';
      unlink.className = 'unlink-btn';
      unlink.textContent = 'Unlink';
      unlink.addEventListener('click', () => {
        this.confirmingUnlink = provider.id;
        this.render(payload);
      });
      actionWrap.append(unlink);
    }

    row.append(dot, title, actionWrap, detail);
    return row;
  }

  private buildAppearance(payload: PanelPayload): HTMLElement {
    const page = document.createElement('div');
    page.className = 'appearance-page';

    // Theme
    const themeGroup = document.createElement('div');
    themeGroup.className = 'field-group';
    const themeLabel = document.createElement('span');
    themeLabel.className = 'field-label';
    themeLabel.textContent = 'Theme';
    const themeSeg = this.buildSegmented(
      THEMES,
      Math.max(0, THEMES.indexOf(payload.theme)),
      (idx) => this.callbacks.onSetTheme(THEMES[idx]),
    );
    themeGroup.append(themeLabel, themeSeg);

    // Transparency
    const opacityGroup = document.createElement('div');
    opacityGroup.className = 'field-group';
    const opacityLabel = document.createElement('span');
    opacityLabel.className = 'field-label';
    opacityLabel.textContent = 'Transparency';
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.className = 'opacity-slider';
    slider.min = '40';
    slider.max = '100';
    slider.step = '5';
    slider.value = String(Math.round(payload.widgetOpacity * 100));
    slider.addEventListener('input', () => {
      const val = Number(slider.value) / 100;
      this.callbacks.onSetOpacity(val);
    });
    opacityGroup.append(opacityLabel, slider);

    // Show desktop widget
    const widgetRow = this.buildSwitchRow('Show desktop widget', payload.widgetVisible, (checked) => {
      this.callbacks.onSetWidgetVisible(checked);
    });

    // Start on login
    const startupRow = this.buildSwitchRow('Start on login', payload.autostartEnabled, async (checked, input) => {
      const res = await this.callbacks.onSetAutostart(checked);
      if (!res.ok) {
        input.checked = res.enabled;
        this.errorMessage = res.error ?? "Couldn't change Start on login.";
      }
    });

    page.append(themeGroup, opacityGroup, widgetRow, startupRow);
    return page;
  }

  private buildSwitchRow(
    labelText: string,
    checked: boolean,
    onChange: (checked: boolean, input: HTMLInputElement) => void,
  ): HTMLElement {
    const row = document.createElement('label');
    row.className = 'switch-row';

    const label = document.createElement('span');
    label.className = 'field-label';
    label.textContent = labelText;

    const sw = document.createElement('span');
    sw.className = 'toggle-switch';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = checked;
    input.addEventListener('change', () => onChange(input.checked, input));
    const slider = document.createElement('span');
    slider.className = 'toggle-slider';

    sw.append(input, slider);
    row.append(label, sw);
    return row;
  }

  private async doConnect(id: ProviderId, mode: ConnectMode): Promise<void> {
    this.errorMessage = null;
    this.busy.add(id);
    if (this.payload) this.render(this.payload);

    try {
      const res = await this.callbacks.onConnect(id, mode);
      if (!res.ok && res.error) {
        this.errorMessage = res.error;
      }
    } finally {
      this.busy.delete(id);
      if (this.payload) this.render(this.payload);
    }
  }
}
