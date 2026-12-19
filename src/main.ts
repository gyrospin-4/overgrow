import '@fontsource-variable/fraunces/index.css';
import '@fontsource-variable/fraunces/wght-italic.css';
import '@fontsource-variable/manrope/index.css';
import Phaser from 'phaser';
import './styles.css';
import { audio } from './audio/AudioEngine';
import { SceneEvent, sceneEvents, type FeedMessage } from './events';
import { GameScene, type GameSceneData } from './game/GameScene';
import { MenuScene } from './game/MenuScene';
import { OnlineClient } from './net/OnlineClient';
import type { LobbyMessage, RecentMatchesResponse } from './net/protocol';
import { ROMAN, formatTime } from './game/config';
import { hashString } from './game/rng';
import type {
  EliminationCause,
  HudSnapshot,
  LeaderRow,
  ResultPayload,
} from './game/types';
import {
  clampVolume,
  loadSettings,
  saveSettings,
  type OvergrowSettings,
} from './settings';

type ScreenName = 'home' | 'lobby' | 'game';

interface YouDiedInfo {
  placement: number;
  cause: EliminationCause;
  killerName: string | null;
  online: boolean;
}

const SEED_WORDS = ['moss', 'fern', 'ember', 'lumen', 'tide', 'hush', 'reed', 'wren'];
const GUEST_ID_KEY = 'overgrow.guest.v1';
const NAME_KEY = 'overgrow.name.v1';

function ordinal(value: number): string {
  const mod100 = value % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${value}th`;
  switch (value % 10) {
    case 1:
      return `${value}st`;
    case 2:
      return `${value}nd`;
    case 3:
      return `${value}rd`;
    default:
      return `${value}th`;
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeColor(value: string): string {
  return /^#[0-9a-f]{6}$/i.test(value) ? value : '#8fa98a';
}

/**
 * The DOM side of OVERGROW. It owns screens, settings and overlays, starts and
 * stops Phaser scenes, and turns HUD snapshots into small DOM updates.
 */
class OvergrowApp {
  private phaser!: Phaser.Game;
  private screen: ScreenName = 'home';

  private settings: OvergrowSettings = loadSettings();
  private hud: HudSnapshot | null = null;

  private resultOpen = false;
  private paused = false;
  private settingsOpen = false;
  private guideOpen = false;
  private sceneReady = false;

  private currentSeedText = 'moss-417';
  private currentSeed = 0;
  private touchMode = false;

  private leaderboardSignature = '';
  private lastRegion = '';
  private countdownValue: number | null = null;
  private regionTimer = 0;

  private modalTrigger: HTMLElement | null = null;

  // Online state
  private online: OnlineClient | null = null;
  private onlineMode = false;
  private onlineBusy = false;
  private waitLobby: LobbyMessage | null = null;
  private guestId = '';
  private onlineName = '';

  private readonly nodeCache = new Map<string, HTMLElement>();
  private readonly textCache = new Map<string, string>();
  private readonly widthCache = new Map<string, string>();

  // -----------------------------------------------------------------------
  // Boot
  // -----------------------------------------------------------------------

  init(): void {
    this.settings = loadSettings();
    this.applySettings();
    this.currentSeedText = 'moss-417';
    this.currentSeed = hashString(this.currentSeedText);

    this.touchMode = this.detectTouch();
    if (this.touchMode) document.body.classList.add('touch-mode');

    this.bindUi();
    this.bindSceneEvents();
    this.bindGlobalEvents();
    this.initPhaser();

    this.syncSettingsControls();
    this.syncSoundLabels();
    this.setSeedValue('moss-417');
    this.guestId = this.loadGuestId();
    this.onlineName = this.loadOnlineName();
    const nameInput = this.el<HTMLInputElement>('online-name');
    if (nameInput) nameInput.value = this.onlineName;
    this.setLobbyTab('solo');
    this.setScreen('home');

    // Small hook for automated smoke checks. It is not used by the interface.
    (
      window as unknown as {
        __overgrow?: {
          app: OvergrowApp;
          sim: () => ReturnType<GameScene['simulation']> | null;
          scene: () => GameScene | null;
          online: () => OnlineClient | null;
        };
      }
    ).__overgrow = {
      app: this,
      sim: () => this.getGameScene()?.simulation() ?? null,
      scene: () => this.getGameScene(),
      online: () => this.online,
    };
  }

  private detectTouch(): boolean {
    try {
      if (window.matchMedia('(pointer: coarse)').matches) return true;
      return (
        navigator.maxTouchPoints > 0 &&
        window.matchMedia('(hover: none)').matches
      );
    } catch {
      return false;
    }
  }

  private initPhaser(): void {
    this.phaser = new Phaser.Game({
      type: Phaser.AUTO,
      parent: 'game-root',
      backgroundColor: '#071612',
      scale: {
        mode: Phaser.Scale.RESIZE,
        autoCenter: Phaser.Scale.CENTER_BOTH,
        width: window.innerWidth,
        height: window.innerHeight,
      },
      render: {
        antialias: true,
        roundPixels: false,
        powerPreference: 'high-performance',
      },
      input: { activePointers: 2 },
      disableContextMenu: true,
      audio: { noAudio: true },
      banner: false,
      scene: [MenuScene, GameScene],
    });
  }

  private whenReady(action: () => void): void {
    if (this.phaser && this.phaser.isBooted) action();
    else if (this.phaser) this.phaser.events.once('ready', action);
  }

  private getGameScene(): GameScene | null {
    if (!this.phaser || !this.phaser.isBooted) return null;
    if (!this.phaser.scene.getScene('GameScene')) return null;
    return this.phaser.scene.getScene('GameScene') as GameScene;
  }

  // -----------------------------------------------------------------------
  // DOM helpers
  // -----------------------------------------------------------------------

  private el<T extends HTMLElement = HTMLElement>(id: string): T | null {
    const cached = this.nodeCache.get(id);
    if (cached) return cached as T;
    const found = document.getElementById(id);
    if (!found) return null;
    this.nodeCache.set(id, found);
    return found as T;
  }

  private setText(id: string, text: string): void {
    if (this.textCache.get(id) === text) return;
    const node = this.el(id);
    if (!node) return;
    node.textContent = text;
    this.textCache.set(id, text);
  }

  private setWidth(id: string, percent: number): void {
    const width = `${Math.max(0, Math.min(100, percent)).toFixed(1)}%`;
    if (this.widthCache.get(id) === width) return;
    const node = this.el(id);
    if (!node) return;
    node.style.width = width;
    this.widthCache.set(id, width);
  }

  // -----------------------------------------------------------------------
  // Screens and match lifecycle
  // -----------------------------------------------------------------------

  private setScreen(screen: ScreenName): void {
    this.screen = screen;
    document.body.dataset.screen = screen;
    document.body.classList.toggle('in-game', screen === 'game');
    const hud = this.el('hud');
    if (hud) hud.setAttribute('aria-hidden', screen === 'game' ? 'false' : 'true');
  }

  private openLobby(tab: 'solo' | 'online' = 'solo'): void {
    this.audioClick();
    this.setScreen('lobby');
    this.setLobbyTab(tab);
    const seedInput = this.el<HTMLInputElement>('seed-input');
    if (seedInput && !seedInput.value.trim()) this.setSeedValue(this.randomSeed());
    this.updateSeedPreview();
    const focusTarget =
      tab === 'online' ? this.el<HTMLInputElement>('online-name') : seedInput;
    window.setTimeout(() => focusTarget?.focus({ preventScroll: true }), 80);
  }

  private randomSeed(): string {
    const word = SEED_WORDS[Math.floor(Math.random() * SEED_WORDS.length)];
    return `${word}-${Math.floor(100 + Math.random() * 900)}`;
  }

  private cleanSeed(raw: string): string {
    const cleaned = raw
      .trim()
      .replace(/\s+/g, '-')
      .replace(/[^a-zA-Z0-9_.-]/g, '')
      .slice(0, 24);
    return cleaned || this.randomSeed();
  }

  private fingerprint(text: string): string {
    return hashString(text).toString(36).toUpperCase().padStart(6, '0').slice(0, 6);
  }

  private setSeedValue(value: string): void {
    const input = this.el<HTMLInputElement>('seed-input');
    if (input) input.value = value;
    this.updateSeedPreview();
  }

  private updateSeedPreview(): void {
    const input = this.el<HTMLInputElement>('seed-input');
    const code = this.el('seed-fingerprint');
    if (!input || !code) return;
    const raw = input.value.trim();
    code.textContent = raw ? `#${this.fingerprint(raw)}` : '#------';
  }

  private startMatch(seedText?: string): void {
    audio.unlock();
    this.audioClick();
    // A solo study never shares a connection with an online room.
    this.disconnectOnline();
    this.onlineMode = false;
    this.setPauseButtonMode(false);
    document.body.classList.remove('mode-online');

    const input = this.el<HTMLInputElement>('seed-input');
    const seed = this.cleanSeed(seedText ?? input?.value ?? this.currentSeedText);
    this.currentSeedText = seed;
    this.currentSeed = hashString(seed);

    this.closeAllOverlays();
    this.paused = false;
    this.resultOpen = false;
    this.sceneReady = false;

    document.body.classList.remove('is-spectating', 'is-paused');
    this.resetHudForNewMatch();
    this.setScreen('game');
    this.setText('lb-seed', `#${this.fingerprint(seed)}`);

    const data: GameSceneData = { seedText: seed };
    this.whenReady(() => {
      this.phaser.scene.stop('MenuScene');
      this.phaser.scene.start('GameScene', data);
    });
  }

  private goHome(): void {
    this.audioClick();
    this.closeAllOverlays();
    this.disconnectOnline();
    this.onlineMode = false;
    this.setPauseButtonMode(false);
    this.paused = false;
    this.resultOpen = false;
    this.sceneReady = false;

    document.body.classList.remove('mode-online', 'is-spectating', 'is-paused');
    this.clearFeed();
    const region = this.el('region-banner');
    region?.classList.remove('active');
    this.lastRegion = '';
    this.setScreen('home');

    this.whenReady(() => {
      this.phaser.scene.stop('GameScene');
      this.phaser.scene.start('MenuScene');
    });
  }

  private resetHudForNewMatch(): void {
    this.hud = null;
    this.leaderboardSignature = '';
    this.lastRegion = '';
    this.countdownValue = null;

    this.setText('growth-micro', 'You are growing');
    this.setText('growth-stage-index', 'I / V');
    this.setText('growth-stage-name', 'Sporeling');
    this.setText('growth-mass-value', '24');
    this.setText('growth-next-label', 'Next: Sprout');
    this.setText('growth-next-at', '40 mass');
    this.setWidth('growth-fill', 0);

    this.setText('zone-label', 'Habitat stable');
    this.setText('zone-sub', 'Closes in 00:16');
    this.setWidth('zone-meter-fill', 0);
    const pill = this.el('zone-pill');
    if (pill) pill.dataset.mode = 'hold';
    this.el('zone-warning')?.classList.remove('active');
    this.el('danger-vignette')?.classList.remove('active');

    this.setText('match-timer', '00:00');
    this.setText('alive-count', '8');
    this.setText('total-count', '8');

    this.setText('surge-btn-state', 'Ready');
    this.setWidth('surge-fill', 100);
    const surgeHint = this.el('surge-hint');
    if (surgeHint) surgeHint.dataset.ready = 'true';
    const surgeBtn = this.el<HTMLButtonElement>('surge-btn');
    if (surgeBtn) surgeBtn.disabled = false;

    this.setText('death-text', '');
    this.el('death-banner')?.classList.remove('active');
    this.el('countdown')?.classList.remove('active');
    this.el('region-banner')?.classList.remove('active');
    this.setText('leaderboard-list', '');
    this.el('leaderboard-list')!.innerHTML = '';
    this.clearFeed();
  }

  // -----------------------------------------------------------------------
  // UI bindings
  // -----------------------------------------------------------------------

  private bindUi(): void {
    const seedInput = this.el<HTMLInputElement>('seed-input');

    this.on('btn-play', 'click', () => this.openLobby());
    this.on('btn-guest-home', 'click', () => this.startMatch(this.randomSeed()));
    this.on('btn-lobby-back', 'click', () => this.goHome());

    this.on('btn-random-seed', 'click', () => {
      this.audioClick();
      this.setSeedValue(this.randomSeed());
      seedInput?.focus({ preventScroll: true });
    });

    document.querySelectorAll<HTMLButtonElement>('.seed-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        this.audioClick();
        this.setSeedValue(chip.dataset.seed ?? this.randomSeed());
        seedInput?.focus({ preventScroll: true });
      });
    });

    seedInput?.addEventListener('input', () => this.updateSeedPreview());
    seedInput?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        this.startMatch(seedInput.value);
      }
    });

    this.on('btn-start-match', 'click', () => this.startMatch());

    // --- Online habitat -------------------------------------------------
    this.on('btn-online-home', 'click', () => this.openLobby('online'));
    this.on('tab-solo', 'click', () => {
      this.audioClick();
      this.setLobbyTab('solo');
    });
    this.on('tab-online', 'click', () => {
      this.audioClick();
      this.setLobbyTab('online');
      window.setTimeout(
        () => this.el<HTMLInputElement>('online-name')?.focus({ preventScroll: true }),
        40,
      );
    });

    const onlineNameInput = this.el<HTMLInputElement>('online-name');
    onlineNameInput?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        void this.connectOnline('quick');
      }
    });

    this.on('btn-online-quick', 'click', () => void this.connectOnline('quick'));
    this.on('btn-online-create', 'click', () => void this.connectOnline('create'));
    this.on('btn-online-join', 'click', () => void this.connectOnline('join'));

    const codeInput = this.el<HTMLInputElement>('online-code-input');
    codeInput?.addEventListener('input', () => {
      codeInput.value = codeInput.value
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
        .slice(0, 4);
    });
    codeInput?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        void this.connectOnline('join');
      }
    });

    this.on('btn-wait-start', 'click', () => {
      this.audioClick();
      if (!this.el<HTMLButtonElement>('btn-wait-start')?.disabled) {
        this.online?.startNow();
      }
    });
    this.on('btn-wait-leave', 'click', () => {
      this.audioClick();
      void this.leaveOnline();
    });

    this.on('pause-btn', 'click', () => {
      if (this.onlineMode) this.openLeaveDialog();
      else this.setPaused(true);
    });
    this.on('btn-leave-cancel', 'click', () => {
      this.audioClick();
      this.closeLeaveDialog();
    });
    this.on('btn-leave-confirm', 'click', () => {
      this.closeLeaveDialog();
      this.goHome();
    });
    this.on('btn-resume', 'click', () => {
      this.audioClick();
      this.setPaused(false);
    });
    this.on('btn-pause-restart', 'click', () => this.startMatch(this.currentSeedText));
    this.on('btn-pause-leave', 'click', () => this.goHome());
    this.on('btn-pause-settings', 'click', () => this.openSettings());
    this.on('btn-pause-guide', 'click', () => this.openGuide());

    this.on('btn-rematch', 'click', () => {
      if (this.onlineMode) {
        this.playOnlineAgain();
        return;
      }
      this.startMatch(this.currentSeedText);
    });
    this.on('btn-new-seed', 'click', () => this.startMatch(this.randomSeed()));
    this.on('btn-result-home', 'click', () => this.goHome());

    document
      .querySelectorAll<HTMLButtonElement>('.js-sound-toggle')
      .forEach((button) => {
        button.addEventListener('click', () => this.toggleSound());
      });
    document
      .querySelectorAll<HTMLButtonElement>('.js-open-settings')
      .forEach((button) => {
        button.addEventListener('click', () => this.openSettings());
      });
    document
      .querySelectorAll<HTMLButtonElement>('.js-open-guide')
      .forEach((button) => {
        button.addEventListener('click', () => this.openGuide());
      });

    this.on('settings-close', 'click', () => this.closeSettings());
    this.on('settings-done', 'click', () => this.closeSettings());
    this.on('guide-close', 'click', () => this.closeGuide());
    this.on('guide-done', 'click', () => this.closeGuide());

    this.on('setting-sound', 'change', () => {
      const turningOn = this.el<HTMLInputElement>('setting-sound')?.checked === true;
      this.readSettingsFromControls();
      if (turningOn) {
        audio.unlock();
        audio.uiClick();
      }
    });
    this.on('setting-volume', 'input', () => this.readSettingsFromControls());
    this.on('setting-reduce-motion', 'change', () => this.readSettingsFromControls());

    const settingsModal = this.el('modal-settings');
    settingsModal?.addEventListener('click', (event) => {
      if (event.target === settingsModal) this.closeSettings();
    });
    const guideModal = this.el('modal-guide');
    guideModal?.addEventListener('click', (event) => {
      if (event.target === guideModal) this.closeGuide();
    });
  }

  private on(
    id: string,
    eventName: keyof HTMLElementEventMap | string,
    handler: (event: Event) => void,
  ): void {
    const node = this.el(id);
    node?.addEventListener(eventName, handler);
  }

  private bindSceneEvents(): void {
    sceneEvents.on(SceneEvent.Ready, () => {
      this.sceneReady = true;
      this.getGameScene()?.setPaused(this.paused);
    });
    sceneEvents.on(SceneEvent.Hud, (hud: HudSnapshot) => this.onHud(hud));
    sceneEvents.on(SceneEvent.Ended, (result: ResultPayload) => this.onEnded(result));
    sceneEvents.on(SceneEvent.YouDied, (info: YouDiedInfo) => this.onYouDied(info));
    sceneEvents.on(SceneEvent.Feed, (message: FeedMessage) =>
      this.addFeed(message.text, message.tone),
    );
  }

  private bindGlobalEvents(): void {
    const unlock = (): void => audio.unlock();
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('keydown', unlock, { passive: true });

    window.addEventListener(
      'pointerdown',
      (event) => {
        if (event.pointerType === 'touch' && !this.touchMode) {
          this.touchMode = true;
          document.body.classList.add('touch-mode');
        }
      },
      { passive: true },
    );

    window.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || event.repeat) return;
      const waitOverlay = this.el('overlay-online-wait');
      if (waitOverlay && !waitOverlay.classList.contains('hidden')) {
        event.preventDefault();
        void this.leaveOnline();
        return;
      }
      if (this.settingsOpen) {
        event.preventDefault();
        this.closeSettings();
        return;
      }
      if (this.guideOpen) {
        event.preventDefault();
        this.closeGuide();
        return;
      }
      if (this.screen === 'lobby') {
        event.preventDefault();
        this.goHome();
        return;
      }
      if (this.screen === 'game' && !this.resultOpen) {
        event.preventDefault();
        // Online habitats never pause: other players keep swimming.
        if (this.onlineMode) {
          this.openLeaveDialog();
          return;
        }
        this.setPaused(!this.paused);
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (
        document.hidden &&
        this.screen === 'game' &&
        !this.resultOpen &&
        !this.paused &&
        !this.onlineMode
      ) {
        this.setPaused(true);
      }
    });
  }

  private audioClick(): void {
    audio.unlock();
    audio.uiClick();
  }

  // -----------------------------------------------------------------------
  // Settings and guides
  // -----------------------------------------------------------------------

  private applySettings(): void {
    document.documentElement.classList.toggle(
      'reduce-motion',
      this.settings.reduceMotion,
    );
    audio.configure(this.settings.sound, this.settings.volume);
    sceneEvents.emit(SceneEvent.SettingsChanged, { ...this.settings });
  }

  private syncSettingsControls(): void {
    const sound = this.el<HTMLInputElement>('setting-sound');
    const volume = this.el<HTMLInputElement>('setting-volume');
    const reduce = this.el<HTMLInputElement>('setting-reduce-motion');
    if (sound) sound.checked = this.settings.sound;
    if (volume) volume.value = String(Math.round(this.settings.volume * 100));
    if (reduce) reduce.checked = this.settings.reduceMotion;
    this.setText('volume-value', `${Math.round(this.settings.volume * 100)}%`);
  }

  private readSettingsFromControls(): void {
    const sound = this.el<HTMLInputElement>('setting-sound');
    const volume = this.el<HTMLInputElement>('setting-volume');
    const reduce = this.el<HTMLInputElement>('setting-reduce-motion');
    const previousSound = this.settings.sound;

    this.settings = {
      sound: sound ? sound.checked : true,
      volume: clampVolume(volume ? Number(volume.value) / 100 : 0.65),
      reduceMotion: reduce ? reduce.checked : false,
    };
    saveSettings(this.settings);
    this.applySettings();
    this.setText('volume-value', `${Math.round(this.settings.volume * 100)}%`);
    this.syncSoundLabels();

    if (this.settings.sound && !previousSound) {
      audio.unlock();
      audio.uiClick();
    }
  }

  private syncSoundLabels(): void {
    document
      .querySelectorAll<HTMLButtonElement>('.js-sound-toggle')
      .forEach((button) => {
        button.setAttribute('aria-pressed', String(this.settings.sound));
        button.setAttribute(
          'aria-label',
          this.settings.sound ? 'Sound on' : 'Sound off',
        );
        const label = button.querySelector<HTMLElement>('.sound-state');
        if (label) label.textContent = this.settings.sound ? 'Sound on' : 'Sound off';
      });
  }

  private toggleSound(): void {
    this.settings = { ...this.settings, sound: !this.settings.sound };
    saveSettings(this.settings);
    this.applySettings();
    this.syncSettingsControls();
    this.syncSoundLabels();
    if (this.settings.sound) {
      audio.unlock();
      audio.uiClick();
    }
  }

  private rememberTrigger(): void {
    this.modalTrigger =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }

  private restoreTrigger(): void {
    const trigger = this.modalTrigger;
    this.modalTrigger = null;
    if (trigger && trigger.isConnected) {
      window.setTimeout(() => trigger.focus({ preventScroll: true }), 20);
    }
  }

  private openSettings(): void {
    if (this.guideOpen) this.closeGuide(false);
    if (this.settingsOpen) return;
    this.rememberTrigger();
    this.syncSettingsControls();
    this.settingsOpen = true;
    this.el('modal-settings')?.classList.remove('hidden');
    this.audioClick();
    window.setTimeout(
      () => this.el('settings-close')?.focus({ preventScroll: true }),
      30,
    );
  }

  private closeSettings(restoreFocus = true): void {
    if (!this.settingsOpen) return;
    this.settingsOpen = false;
    this.el('modal-settings')?.classList.add('hidden');
    this.audioClick();
    if (restoreFocus) this.restoreTrigger();
  }

  private openGuide(): void {
    if (this.guideOpen) return;
    if (this.settingsOpen) this.closeSettings(false);
    this.rememberTrigger();
    this.guideOpen = true;
    this.el('modal-guide')?.classList.remove('hidden');
    this.audioClick();
    window.setTimeout(
      () => this.el('guide-close')?.focus({ preventScroll: true }),
      30,
    );
  }

  private closeGuide(restoreFocus = true): void {
    if (!this.guideOpen) return;
    this.guideOpen = false;
    this.el('modal-guide')?.classList.add('hidden');
    this.audioClick();
    if (restoreFocus) this.restoreTrigger();
  }

  private closeAllOverlays(): void {
    this.settingsOpen = false;
    this.guideOpen = false;
    this.paused = false;
    this.el('modal-settings')?.classList.add('hidden');
    this.el('modal-guide')?.classList.add('hidden');
    this.el('screen-pause')?.classList.add('hidden');
    this.el('screen-result')?.classList.add('hidden');
    this.el('screen-leave')?.classList.add('hidden');
    this.modalTrigger = null;
    const banner = this.el('death-banner');
    banner?.classList.remove('active');
    document.body.classList.remove('is-paused');
  }

  // -----------------------------------------------------------------------
  // Leave online match dialog
  // -----------------------------------------------------------------------

  private openLeaveDialog(): void {
    if (this.screen !== 'game' || this.resultOpen || !this.onlineMode) return;
    this.el('screen-leave')?.classList.remove('hidden');
    window.setTimeout(
      () => this.el('btn-leave-cancel')?.focus({ preventScroll: true }),
      30,
    );
  }

  private closeLeaveDialog(): void {
    const overlay = this.el('screen-leave');
    if (!overlay || overlay.classList.contains('hidden')) return;
    overlay.classList.add('hidden');
    this.el('pause-btn')?.focus({ preventScroll: true });
  }

  private setPauseButtonMode(online: boolean): void {
    const button = this.el('pause-btn');
    if (!button) return;
    button.setAttribute('aria-label', online ? 'Leave habitat' : 'Pause match');
    button.setAttribute('title', online ? 'Leave habitat (Esc)' : 'Pause (Esc)');
  }

  // -----------------------------------------------------------------------
  // Pause
  // -----------------------------------------------------------------------

  private setPaused(value: boolean): void {
    if (this.onlineMode) return;
    if (value && (this.screen !== 'game' || this.resultOpen)) return;
    if (this.paused === value) return;

    this.paused = value;
    if (this.sceneReady) {
      this.getGameScene()?.setPaused(value);
    }
    this.el('screen-pause')?.classList.toggle('hidden', !value);
    document.body.classList.toggle('is-paused', value);

    if (value) {
      window.setTimeout(
        () => this.el('btn-resume')?.focus({ preventScroll: true }),
        30,
      );
    } else {
      this.el('pause-btn')?.focus({ preventScroll: true });
    }
  }

  // -----------------------------------------------------------------------
  // HUD updates
  // -----------------------------------------------------------------------

  private onHud(hud: HudSnapshot): void {
    this.hud = hud;

    // Countdown plate.
    const countdownPlate = this.el('countdown');
    if (!this.resultOpen && hud.status === 'countdown') {
      const count = Math.max(1, Math.ceil(hud.countdown));
      if (count !== this.countdownValue) {
        this.countdownValue = count;
        this.setText('countdown-num', String(count));
        if (countdownPlate) {
          countdownPlate.classList.remove('pop');
          // Reading offsetWidth restarts the CSS animation.
          void countdownPlate.offsetWidth;
          countdownPlate.classList.add('pop');
        }
      }
      countdownPlate?.classList.add('active');
    } else {
      countdownPlate?.classList.remove('active');
    }

    // Growth card.
    if (hud.spectating) {
      this.setText('growth-micro', 'Spectating the finale');
      this.setText('growth-stage-index', `#${hud.spectating.rank}`);
      this.setText('growth-stage-name', `${hud.spectating.name} leads`);
      this.setText('growth-mass-value', String(hud.spectating.mass));
      this.setText(
        'growth-next-label',
        this.onlineMode ? 'Watching the finale' : 'Finale at 4× speed',
      );
      this.setText('growth-next-at', '');
      this.setWidth('growth-fill', 100);
    } else {
      this.setText('growth-micro', 'You are growing');
      const romanStage =
        ROMAN[Math.min(hud.stageIndex, ROMAN.length - 1)] ?? 'I';
      const romanTotal =
        ROMAN[Math.min(hud.stageTotal - 1, ROMAN.length - 1)] ?? 'V';
      this.setText('growth-stage-index', `${romanStage} / ${romanTotal}`);
      this.setText('growth-stage-name', hud.stageName);
      this.setText('growth-mass-value', String(hud.mass));
      this.setText(
        'growth-next-label',
        hud.nextStageAt !== null ? `Next: ${hud.nextStageName}` : 'Apex form reached',
      );
      this.setText(
        'growth-next-at',
        hud.nextStageAt !== null ? `${hud.nextStageAt} mass` : '',
      );
      this.setWidth('growth-fill', hud.stageProgress * 100);
    }

    // Habitat ring.
    this.setText('zone-label', hud.zoneLabel);
    this.setText('zone-sub', hud.zoneSub);
    this.setWidth('zone-meter-fill', hud.zoneProgress * 100);
    const pill = this.el('zone-pill');
    if (pill) {
      pill.dataset.mode = hud.zoneFinal
        ? 'final'
        : hud.zoneClosing
          ? 'shrink'
          : 'hold';
    }
    this.el('zone-warning')?.classList.toggle('active', hud.outside);
    this.el('danger-vignette')?.classList.toggle('active', hud.outside);

    // Timer, alive counter and boost.
    this.setText('match-timer', hud.timer);
    this.setText('alive-count', String(hud.aliveCount));
    this.setText('total-count', String(hud.total));

    this.setWidth('surge-fill', hud.boostRatio * 100);
    const surgeHint = this.el('surge-hint');
    if (surgeHint) surgeHint.dataset.ready = String(hud.boostReady);
    const surgeBtn = this.el<HTMLButtonElement>('surge-btn');
    if (surgeBtn) surgeBtn.disabled = !(hud.boostReady && hud.playerAlive && !hud.spectating);
    this.setText('surge-btn-state', hud.boostReady ? 'Ready' : 'Wait');

    // Leaderboard.
    const rows: LeaderRow[] = [...hud.leaders];
    if (
      hud.playerRow &&
      !hud.leaders.some((row) => row.isPlayer) &&
      hud.playerAlive
    ) {
      rows.push(hud.playerRow);
    }
    const signature = `${rows
      .map((row) => `${row.id}:${row.mass}:${row.isPlayer ? 'p' : 'b'}`)
      .join('|')}#${hud.playerRank}#${hud.playerAlive ? 'a' : 'd'}#${
      hud.spectating ? 's' : 'n'
    }`;

    if (signature !== this.leaderboardSignature) {
      this.leaderboardSignature = signature;
      const list = this.el('leaderboard-list');
      if (list) this.renderLeaderboard(list, hud, rows);
    }

    // Region banner shows once when the player swims into a new territory.
    if (
      !hud.spectating &&
      hud.playerAlive &&
      hud.regionName &&
      hud.regionName !== this.lastRegion
    ) {
      this.lastRegion = hud.regionName;
      this.showRegionBanner(hud.regionName, hud.regionSub);
    }
  }

  private renderLeaderboard(
    list: HTMLElement,
    hud: HudSnapshot,
    rows: LeaderRow[],
  ): void {
    const rankOf = new Map<string, number>();
    hud.leaders.forEach((row, index) => rankOf.set(row.id, index + 1));
    if (hud.playerRow && !rankOf.has(hud.playerRow.id)) {
      rankOf.set(hud.playerRow.id, hud.playerRank);
    }

    let html = '';
    rows.forEach((row, index) => {
      if (index > 0 && !hud.leaders.some((leader) => leader.id === row.id)) {
        html += '<li class="lb-sep" aria-hidden="true"></li>';
      }
      const rank = rankOf.get(row.id) ?? index + 1;
      const color = safeColor(row.color);
      const displayName =
        row.isPlayer && row.name === 'You' ? 'Guest' : row.name;
      const tag = row.isPlayer
        ? '<em>You</em>'
        : row.ai
          ? '<em class="lb-ai">AI</em>'
          : '';
      html += `<li class="lb-row${row.isPlayer ? ' is-player' : ''}">
        <span class="lb-rank">${rank}</span>
        <i class="lb-dot" style="background:${color}"></i>
        <span class="lb-name">${escapeHtml(displayName)}${tag}</span>
        <strong>${Math.round(row.mass)}</strong>
      </li>`;
    });
    list.innerHTML = html;
  }

  private showRegionBanner(name: string, sub: string): void {
    const banner = this.el('region-banner');
    if (!banner) return;
    window.clearTimeout(this.regionTimer);
    this.setText('region-name', name);
    this.setText('region-sub', sub);
    banner.classList.remove('active');
    void banner.offsetWidth;
    banner.classList.add('active');
    this.regionTimer = window.setTimeout(() => {
      banner.classList.remove('active');
    }, 3200);
  }

  private clearFeed(): void {
    const feed = this.el('event-feed');
    if (feed) feed.replaceChildren();
  }

  private addFeed(text: string, tone: FeedMessage['tone']): void {
    const feed = this.el('event-feed');
    if (!feed || this.screen !== 'game') return;

    const item = document.createElement('div');
    item.className = `feed-item tone-${tone}`;
    const dot = document.createElement('span');
    dot.className = 'feed-dot';
    const copy = document.createElement('span');
    copy.textContent = text;
    item.append(dot, copy);
    feed.appendChild(item);

    while (feed.children.length > 4) {
      feed.firstElementChild?.remove();
    }

    window.setTimeout(() => {
      item.classList.add('leaving');
      window.setTimeout(() => item.remove(), 450);
    }, 4200);
  }

  // -----------------------------------------------------------------------
  // Online habitat
  // -----------------------------------------------------------------------

  private loadGuestId(): string {
    try {
      const stored = window.localStorage.getItem(GUEST_ID_KEY);
      if (stored && /^[A-Za-z0-9_-]{8,64}$/.test(stored)) return stored;
      const fresh =
        typeof crypto !== 'undefined' && 'randomUUID' in crypto
          ? crypto.randomUUID()
          : `guest-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
      window.localStorage.setItem(GUEST_ID_KEY, fresh);
      return fresh;
    } catch {
      // Storage can be blocked. A per-tab id still keeps this session together.
      return `guest-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
    }
  }

  private loadOnlineName(): string {
    try {
      const stored = window.localStorage.getItem(NAME_KEY);
      if (stored && stored.trim()) return this.cleanName(stored);
    } catch {
      // Ignore blocked storage.
    }
    return `Guest-${Math.floor(100 + Math.random() * 900)}`;
  }

  private cleanName(raw: string): string {
    const cleaned = raw
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 16);
    return cleaned || `Guest-${Math.floor(100 + Math.random() * 900)}`;
  }

  private saveOnlineName(name: string): void {
    this.onlineName = name;
    try {
      window.localStorage.setItem(NAME_KEY, name);
    } catch {
      // Ignore blocked storage.
    }
  }

  private setLobbyTab(tab: 'solo' | 'online'): void {
    const solo = tab === 'solo';
    const tabSolo = this.el('tab-solo');
    const tabOnline = this.el('tab-online');
    tabSolo?.classList.toggle('is-active', solo);
    tabSolo?.setAttribute('aria-selected', String(solo));
    tabOnline?.classList.toggle('is-active', !solo);
    tabOnline?.setAttribute('aria-selected', String(!solo));
    this.el('lobby-panel-solo')?.classList.toggle('hidden', !solo);
    this.el('lobby-panel-online')?.classList.toggle('hidden', solo);
    this.el('lobby-form-solo')?.classList.toggle('hidden', !solo);
    this.el('lobby-form-online')?.classList.toggle('hidden', solo);
    if (!solo) void this.refreshRecentMatches();
  }

  private setOnlineError(message: string): void {
    this.setText('online-error', message);
  }

  private setOnlineBusy(busy: boolean): void {
    this.onlineBusy = busy;
    for (const id of ['btn-online-quick', 'btn-online-create', 'btn-online-join']) {
      const button = this.el<HTMLButtonElement>(id);
      if (button) button.disabled = busy;
    }
    const label = this.el('btn-online-quick')?.querySelector('span');
    if (label) label.textContent = busy ? 'Finding a habitat…' : 'Find an online match';
  }

  private friendlyOnlineError(error: unknown): string {
    const raw = error instanceof Error ? error.message : '';
    const lower = raw.toLowerCase();
    if (lower.includes('full') || lower.includes('locked') || lower.includes('closed')) {
      return 'That habitat is full or has already started. Try again.';
    }
    if (lower.includes('not found') || lower.includes('no rooms') || lower.includes('no handler')) {
      return 'No open habitat was found. Try again, or create a private one.';
    }
    if (
      lower.includes('four-letter') ||
      lower.includes('no open habitat has that code') ||
      lower.includes('could not reach the game server') ||
      lower.includes('could not find that habitat')
    ) {
      return raw;
    }
    return 'Could not reach the game server. Try again soon.';
  }

  private async connectOnline(mode: 'quick' | 'create' | 'join'): Promise<void> {
    if (this.onlineBusy) return;
    this.audioClick();

    const nameInput = this.el<HTMLInputElement>('online-name');
    const name = this.cleanName(nameInput?.value ?? this.onlineName);
    if (nameInput) nameInput.value = name;
    this.saveOnlineName(name);

    const codeInput = this.el<HTMLInputElement>('online-code-input');
    const code = (codeInput?.value ?? '').trim().toUpperCase();
    if (mode === 'join' && !/^[A-Z0-9]{4}$/.test(code)) {
      this.setOnlineError('Enter the four-character room code.');
      codeInput?.focus();
      return;
    }

    this.setOnlineError('');
    this.setOnlineBusy(true);

    // Leave any room from an earlier round before opening a new one.
    this.disconnectOnline();
    this.onlineMode = false;
    document.body.classList.remove('mode-online');

    const client = new OnlineClient();
    try {
      await client.connect({ mode, name, guestId: this.guestId, code });
    } catch (error) {
      this.setOnlineBusy(false);
      this.setOnlineError(this.friendlyOnlineError(error));
      return;
    }
    this.setOnlineBusy(false);
    this.attachWaitingClient(client);
  }

  private attachWaitingClient(client: OnlineClient): void {
    this.online = client;
    this.showWaitingOverlay();

    client.onLobby = (lobby) => {
      if (this.online === client) this.renderWaiting(lobby);
    };
    client.onStarted = (match) => {
      if (this.online !== client) return;
      this.hideWaitingOverlay();
      this.startOnlineMatch(client, match.lobby);
    };
    client.onClosed = (message) => {
      if (this.online !== client) return;
      this.online = null;
      this.waitLobby = null;
      this.hideWaitingOverlay();
      if (this.onlineMode && this.screen === 'game') {
        // The server went away mid-match. Return to the lobby and say so.
        this.onlineMode = false;
        this.paused = false;
        this.resultOpen = false;
        this.sceneReady = false;
        this.closeAllOverlays();
        document.body.classList.remove('mode-online', 'is-spectating', 'is-paused');
        this.setScreen('lobby');
        this.setLobbyTab('online');
        this.setOnlineError(message);
        this.whenReady(() => {
          this.phaser.scene.stop('GameScene');
          this.phaser.scene.start('MenuScene');
        });
      } else {
        this.setOnlineError(message);
      }
    };
  }

  private showWaitingOverlay(): void {
    this.waitLobby = null;
    this.setText('wait-title', 'Gathering organisms.');
    this.setText('wait-desc', 'Opening your room…');
    this.setText('wait-code', '—');
    this.setText('wait-seed', '—');
    this.setText('wait-timer', '00:00');
    this.setText('wait-fill-note', '');
    const list = this.el('wait-players');
    if (list) {
      list.innerHTML =
        '<li class="wait-player is-bot"><span class="wait-name">Waiting for the room roster…</span></li>';
    }
    const start = this.el<HTMLButtonElement>('btn-wait-start');
    if (start) start.disabled = true;
    this.el('overlay-online-wait')?.classList.remove('hidden');
    window.setTimeout(
      () => this.el('btn-wait-leave')?.focus({ preventScroll: true }),
      40,
    );
  }

  private hideWaitingOverlay(): void {
    this.el('overlay-online-wait')?.classList.add('hidden');
  }

  private renderWaiting(lobby: LobbyMessage): void {
    if (lobby.phase !== 'waiting' || !this.online) return;
    this.waitLobby = lobby;
    this.setText('wait-code', lobby.code);
    this.setText('wait-seed', `#${this.fingerprint(lobby.seedText)}`);
    this.setText('wait-timer', formatTime(Math.ceil(lobby.waitLeftMs / 1000)));

    const myId = this.online.myId;
    const list = this.el('wait-players');
    if (list) {
      let html = '';
      lobby.players.forEach((player, index) => {
        const mine = player.id === myId;
        html += `<li class="wait-player${mine ? ' is-you' : ''}">
          <span class="wait-rank">${String(index + 2).padStart(2, '0')}</span>
          <span class="wait-name">${escapeHtml(player.name)}</span>
          ${mine ? '<em>You</em>' : '<em class="wait-human">Player</em>'}
        </li>`;
      });
      for (let i = 0; i < lobby.botFill; i++) {
        html += `<li class="wait-player is-bot">
          <span class="wait-rank">${String(lobby.players.length + i + 1).padStart(2, '0')}</span>
          <span class="wait-name">AI organism</span>
          <em class="wait-ai">AI</em>
        </li>`;
      }
      list.innerHTML = html;
    }

    this.setText(
      'wait-fill-note',
      lobby.botFill > 0
        ? `${lobby.botFill} empty seat${lobby.botFill === 1 ? '' : 's'} will be filled by AI organisms when the match starts.`
        : 'All 8 seats are filled with players.',
    );
    this.setText(
      'wait-title',
      lobby.private ? 'Your private habitat is open.' : 'Gathering organisms.',
    );
    this.setText(
      'wait-desc',
      lobby.private
        ? 'Share the room code with your friends. The match starts when someone presses Start now, when all eight seats fill, or when the timer runs out.'
        : 'Your room is open to other players. The match starts when someone presses Start now, when all eight seats fill, or when the timer runs out.',
    );
    const start = this.el<HTMLButtonElement>('btn-wait-start');
    if (start) start.disabled = false;
  }

  private async leaveOnline(): Promise<void> {
    const client = this.online;
    this.online = null;
    this.waitLobby = null;
    this.hideWaitingOverlay();
    if (client) {
      client.onLobby = null;
      client.onStarted = null;
      client.onClosed = null;
      await client.leave();
    }
    this.el<HTMLButtonElement>('btn-online-quick')?.focus({ preventScroll: true });
  }

  /** Fire-and-forget leave used when a screen change replaces the room. */
  private disconnectOnline(): void {
    const client = this.online;
    this.online = null;
    this.waitLobby = null;
    this.hideWaitingOverlay();
    if (!client) return;
    client.onLobby = null;
    client.onStarted = null;
    client.onClosed = null;
    void client.leave();
  }

  private startOnlineMatch(client: OnlineClient, lobby: LobbyMessage): void {
    audio.unlock();
    this.audioClick();
    this.closeAllOverlays();
    this.hideWaitingOverlay();
    this.paused = false;
    this.resultOpen = false;
    this.sceneReady = false;
    this.onlineMode = true;
    this.setPauseButtonMode(true);
    this.currentSeedText = lobby.seedText;
    document.body.classList.add('mode-online');
    document.body.classList.remove('is-spectating', 'is-paused');
    this.resetHudForNewMatch();
    this.setScreen('game');
    this.setText('lb-seed', `#${this.fingerprint(lobby.seedText)}`);
    this.addFeed(
      `Online habitat · room ${lobby.code} · ${lobby.players.length} player${lobby.players.length === 1 ? '' : 's'}`,
      'lime',
    );

    const data: GameSceneData = { seedText: lobby.seedText, online: client };
    this.whenReady(() => {
      this.phaser.scene.stop('MenuScene');
      this.phaser.scene.start('GameScene', data);
    });
  }

  private playOnlineAgain(): void {
    if (this.onlineBusy) return;
    this.disconnectOnline();
    this.closeAllOverlays();
    this.resultOpen = false;
    this.onlineMode = false;
    this.sceneReady = false;
    document.body.classList.remove('mode-online', 'is-spectating', 'is-paused');
    this.whenReady(() => {
      this.phaser.scene.stop('GameScene');
      this.phaser.scene.start('MenuScene');
    });
    this.setScreen('lobby');
    this.setLobbyTab('online');
    void this.connectOnline('quick');
  }

  private async refreshRecentMatches(): Promise<void> {
    const list = this.el('online-recent-list');
    if (!list) return;
    try {
      const response = await fetch('/api/matches/recent?limit=4', {
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) throw new Error(`status ${response.status}`);
      const data = (await response.json()) as RecentMatchesResponse;
      if (!Array.isArray(data.matches) || data.matches.length === 0) {
        list.innerHTML =
          '<li class="recent-empty">No online matches yet. Be the first.</li>';
        return;
      }
      list.innerHTML = data.matches
        .map((match) => {
          const winner = match.winnerName
            ? `${escapeHtml(match.winnerName)} ${
                match.winnerIsHuman
                  ? '<em class="recent-player">player</em>'
                  : '<em class="recent-ai">AI</em>'
              }`
            : 'No winner';
          const time = formatTime(Math.round(match.durationMs / 1000));
          return `<li class="recent-row">
            <span class="recent-winner">${winner}</span>
            <span class="recent-meta">${match.humanCount}P + ${match.botCount} AI · ${time} · ${escapeHtml(match.seedText)}</span>
          </li>`;
        })
        .join('');
    } catch {
      list.innerHTML =
        '<li class="recent-empty">Online play needs the game server.</li>';
    }
  }

  // -----------------------------------------------------------------------
  // Death and results
  // -----------------------------------------------------------------------

  private onYouDied(info: YouDiedInfo): void {
    document.body.classList.add('is-spectating');

    let cause: string;
    if (info.killerName) cause = `Absorbed by ${info.killerName}`;
    else if (info.cause === 'dried') cause = 'The habitat dried you out';
    else if (info.cause === 'thorns') cause = 'The thorns took you';
    else cause = 'You were eliminated';

    this.setText(
      'death-text',
      info.online
        ? `${cause}. You placed ${ordinal(info.placement)}. Watching the finale.`
        : `${cause}. You placed ${ordinal(info.placement)}. Watching the finale at 4× speed.`,
    );
    this.el('death-banner')?.classList.add('active');
    this.el('surge-btn')?.setAttribute('disabled', 'true');
  }

  private onEnded(result: ResultPayload): void {
    if (this.resultOpen) return;
    this.resultOpen = true;
    this.paused = false;
    this.el('death-banner')?.classList.remove('active');
    this.el('countdown')?.classList.remove('active');
    document.body.classList.remove('is-paused');
    document.body.classList.toggle('mode-online', result.online);
    const rematchLabel = this.el('btn-rematch')?.querySelector('span');
    if (rematchLabel) rematchLabel.textContent = result.online ? 'Play again' : 'Rematch';
    this.el('btn-new-seed')?.classList.toggle('hidden', result.online);
    this.fillResult(result);
    this.el('screen-result')?.classList.remove('hidden');
    window.setTimeout(
      () => this.el('btn-rematch')?.focus({ preventScroll: true }),
      50,
    );
  }

  private fillResult(result: ResultPayload): void {
    const card = this.el('result-card');
    card?.classList.toggle('is-win', result.won);

    const prefix = result.online ? 'Online match' : 'Match complete';
    this.setText(
      'result-eyebrow',
      result.won
        ? `${prefix} · Last organism standing`
        : `${prefix} · ${ordinal(result.placement)} place of ${result.total}`,
    );

    if (result.won) {
      this.setText('result-title', 'You outgrew them all.');
      this.setText('result-sub', 'The habitat is yours. For now.');
    } else {
      this.setText('result-title', `${result.winnerName} outgrew the ecosystem.`);
      let sub: string;
      if (result.cause === 'absorbed' && result.killerName) {
        sub = `You were absorbed by ${result.killerName} and placed ${ordinal(
          result.placement,
        )}.`;
      } else if (result.cause === 'dried') {
        sub = `The closing habitat dried you out. You placed ${ordinal(
          result.placement,
        )}.`;
      } else if (result.cause === 'thorns') {
        sub = `A thorn vent drained you. You placed ${ordinal(result.placement)}.`;
      } else {
        sub = `You placed ${ordinal(result.placement)} of ${result.total}.`;
      }
      this.setText('result-sub', sub);
    }

    const champion = this.el('result-champion');
    if (result.won) {
      champion?.classList.add('hidden');
    } else {
      champion?.classList.remove('hidden');
      const swatch = this.el('champion-swatch');
      if (swatch) swatch.style.background = safeColor(result.winnerColor);
      this.setText(
        'champion-text',
        `${result.winnerName} · ${result.winnerMass} mass`,
      );
    }

    this.setText('result-placement', ordinal(result.placement));
    this.setText('result-mass', String(result.finalMass));
    this.setText('result-kills', String(result.kills));
    this.setText('result-time', formatTime(result.elapsed));
    this.setText(
      'result-seed',
      result.online
        ? `Online match · Room ${result.roomCode ?? '—'} · Seed ${result.seedText} · #${this.fingerprint(result.seedText)}`
        : `Seed · ${result.seedText} · #${this.fingerprint(result.seedText)}`,
    );
  }
}

const app = new OvergrowApp();
app.init();
