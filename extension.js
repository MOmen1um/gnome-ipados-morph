// extension.js — unified VSync-driven morph controller for GNOME 50/51.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { DockIconCache } from './dockCache.js';
import { MorphCard } from './morphCard.js';
import { TrapezoidDeformEffect } from './trapezoidEffect.js';
import { InterruptibleMorphPhysics, MorphDirection } from './springSolver.js';

const HANDOFF_FADE_SECONDS = 0.045;
const MIN_SCALE = 0.01;
const MAX_FRAME_DT = 0.05;

function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
}

function normalizeId(rawId) {
    return String(rawId ?? '').trim().toLowerCase().replace(/\.desktop$/, '');
}

export default class IpadosMorphExtension extends Extension {
    enable() {
        this._enabled = true;
        this._settings = this.getSettings();
        this._dockCache = new DockIconCache();

        this._sessions = new Set();          // All active MorphSessions (supports multiple windows per app!)
        this._sessionByActor = new WeakMap(); // Meta.WindowActor -> MorphSession
        this._pendingByApp = new Map();      // normAppId -> MorphSession (click card waiting for map)

        this._lastWindowRects = new Map(); // normAppId -> {x, y, width, height}
        this._recordedProfiles = new Map(); 
        this._hiddenRenderers = new Map(); // Clutter.Actor -> { count, handlerId, origOpacity }
        this._watchedWindows = new WeakSet();
        this._deadActors = new WeakSet();
        this._wobblingIcons = [];


        this._wmSignals = [
            global.window_manager.connect('map', (_wm, a) => this._handleWindowEvent('map', a)),
            global.window_manager.connect('unminimize', (_wm, a) => this._handleWindowEvent('unminimize', a)),
            global.window_manager.connect('minimize', (_wm, a) => this._handleWindowEvent('minimize', a)),
            global.window_manager.connect('destroy', (_wm, a) => this._handleWindowEvent('destroy', a)),
        ];

        this._displaySignal = global.display.connect('window-created',
            (_d, win) => this._watchMetaWindow(win));

        for (const actor of global.get_window_actors()) {
            if (actor?.meta_window)
                this._watchMetaWindow(actor.meta_window);
        }

        this._captureId = global.stage.connect('captured-event',
            (_stage, event) => this._onStageEvent(event));

        this._startFrameLoop();
    }

    disable() {
        this._enabled = false;
        this._stopFrameLoop();

        if (this._captureId) {
            global.stage.disconnect(this._captureId);
            this._captureId = 0;
        }
        if (this._displaySignal) {
            global.display.disconnect(this._displaySignal);
            this._displaySignal = 0;
        }
        for (const id of this._wmSignals)
            global.window_manager.disconnect(id);
        this._wmSignals = [];

        for (const session of [...this._morphsByApp.values()])
            this._finishSession(session, true);
        this._morphsByApp.clear();

        this._restoreAllDockIcons();
        this._dockCache.clear();
        this._settings = null;
    }

    _readPhysicsConfig() {
        return {
            speedMultiplier: clamp(this._settings.get_double('speed-multiplier'), 0.5, 5.0),
            accelCurve: clamp(this._settings.get_double('accel-curve'), 0.0, 0.9),
            stiffness: Math.max(40, this._settings.get_double('spring-stiffness')),
            damping: Math.max(4, this._settings.get_double('spring-damping')),
            cornerLagMs: Math.max(0, this._settings.get_int('corner-lag-ms')),
            taperAmount: clamp(this._settings.get_double('taper-amount'), 0.0, 0.85),
            leanAngle: clamp(this._settings.get_double('lean-angle'), 0.0, 25.0),
            iconWobble: clamp(this._settings.get_double('icon-wobble'), 0.0, 35.0),
            handoffRatio: clamp(this._settings.get_double('handoff-ratio'), 0.2, 0.98),
        };
    }

    _startFrameLoop() {
        this._stopFrameLoop();
        this._lastTickUs = GLib.get_monotonic_time();
        this._timeline = new Clutter.Timeline({
            actor: global.stage,
            duration: 1000,
            repeat_count: -1,
        });
        this._timelineFrameId = this._timeline.connect('new-frame', () => this._onFrame());
        this._timeline.start();
    }

    _stopFrameLoop() {
        if (this._timeline) {
            if (this._timelineFrameId)
                this._timeline.disconnect(this._timelineFrameId);
            this._timeline.stop();
            this._timeline = null;
        }
        this._timelineFrameId = 0;
    }

    _onStageEvent(event) {
        if (!this._enabled || !event || event.type() !== Clutter.EventType.BUTTON_PRESS)
            return Clutter.EVENT_PROPAGATE;
        if (event.get_button() !== 1)
            return Clutter.EVENT_PROPAGATE;

        const [x, y] = event.get_coords();
        const iconInfo = this._dockCache.findAtScreenPoint(x, y, 10);
        if (!iconInfo)
            return Clutter.EVENT_PROPAGATE;

        const normId = normalizeId(iconInfo.appId);
        if (!normId)
            return Clutter.EVENT_PROPAGATE;

        // Check if there is a pending click-card or a currently animating session for this app
        const existing = this._pendingByApp.get(normId) ??
            [...this._sessions].find(s => !s.finished && s.normId === normId);

        if (existing && !existing.finished) {
            const nextDir = existing.direction === MorphDirection.OPEN
                ? MorphDirection.CLOSE
                : MorphDirection.OPEN;
            const nextTarget = nextDir === MorphDirection.OPEN
                ? existing.windowRect
                : iconInfo;

            existing.iconInfo = iconInfo;
            existing.direction = nextDir;
            existing.handedOff = false;
            existing.handoffElapsed = 0;
            this._ensureCardVisible(existing);
            this._hideWindowActor(existing.actor);
            existing.physics.retarget(nextTarget, nextDir, this._readPhysicsConfig());

            if (existing.metaWindow && nextDir === MorphDirection.CLOSE) {
                try {
                    existing.metaWindow.minimize();
                } catch (_e) {}
            }
            return Clutter.EVENT_STOP;
        }

        const activeWs = global.workspace_manager.get_active_workspace();
        const wins = iconInfo.app.get_windows?.() ?? [];
        const minimizedWin = wins.find(w => w.minimized && w.get_workspace() === activeWs);
        const visibleWin = wins.find(w => !w.minimized && w.get_workspace() === activeWs);

        if (!visibleWin) {
            const monitor = Main.layoutManager.primaryMonitor;
            const targetRect = (minimizedWin ? this._getFrameRect(minimizedWin) : null)
                ?? this._lastWindowRects.get(normId)
                ?? {
                    x: Math.round(monitor.x + monitor.width * 0.18),
                    y: Math.round(monitor.y + monitor.height * 0.14),
                    width: Math.round(monitor.width * 0.64),
                    height: Math.round(monitor.height * 0.72),
                };

            const session = this._createSession({
                normId,
                app: iconInfo.app,
                iconInfo,
                windowRect: targetRect,
                direction: MorphDirection.OPEN,
                actor: minimizedWin?.get_compositor_private?.() ?? null,
                metaWindow: minimizedWin ?? null,
            });
            if (!session.actor)
                this._pendingByApp.set(normId, session);
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _watchMetaWindow(metaWindow) {
        if (!metaWindow || this._watchedWindows.has(metaWindow))
            return;
        this._watchedWindows.add(metaWindow);
        metaWindow._wasMin = Boolean(metaWindow.minimized);

        metaWindow.connect('notify::minimized', () => {
            const isMin = Boolean(metaWindow.minimized);
            const wasMin = Boolean(metaWindow._wasMin);
            metaWindow._wasMin = isMin;
            if (!isMin && wasMin) {
                const actor = metaWindow.get_compositor_private();
                if (actor)
                    this._handleWindowEvent('unminimize', actor);
            }
        });
    }

    _handleWindowEvent(kind, actor) {
        if (!this._enabled || !actor || this._deadActors.has(actor))
            return;

        const metaWindow = actor.meta_window;
        if (!metaWindow || metaWindow.window_type !== Meta.WindowType.NORMAL)
            return;
        if (Main.overview.visible && !Main.overview.closing)
            return;

        const isOpen = kind === 'map' || kind === 'unminimize';
        if (!isOpen && !this._settings.get_boolean('animate-close'))
            return;

        // Kill Mutter's built-in transition synchronously on the exact signal frame (fixes keyboard shortcuts!)
        if (this._isActorAlive(actor)) {
            try {
                actor.remove_all_transitions();
                this._completeBuiltinTransition(kind, actor);
                if (isOpen)
                    actor.opacity = 0;
            } catch (_e) {}
        }

        const tracker = Shell.WindowTracker.get_default();
        const app = tracker.get_window_app(metaWindow);
        const normId = normalizeId(app?.get_id?.() ?? metaWindow.get_wm_class?.() ?? '');
        const frameRect = this._getFrameRect(metaWindow);

        if (!isOpen && frameRect && normId)
            this._lastWindowRects.set(normId, { ...frameRect });

        if (!isOpen && frameRect && normId)
            this._lastWindowRects.set(normId, { ...frameRect });

        // Execute synchronously without idle delay so keyboard shortcuts interrupt instantly
        this._bindWindowToSession(kind, actor, metaWindow, app, normId, frameRect);
    }




    _bindWindowToSession(kind, actor, metaWindow, app, normId, fallbackRect) {
        const isOpen = kind === 'map' || kind === 'unminimize';
        const direction = isOpen ? MorphDirection.OPEN : MorphDirection.CLOSE;
        const alive = this._isActorAlive(actor);

        const freshRect = this._getFrameRect(metaWindow) ?? fallbackRect;
        if (freshRect && normId)
            this._lastWindowRects.set(normId, { ...freshRect });

        const iconInfo = this._dockCache.findForWindow(metaWindow);

        // 1. Check if THIS specific window actor already has an active animation
        const actorSession = alive ? this._sessionByActor.get(actor) : null;
        if (actorSession && !actorSession.finished) {
            actorSession.iconInfo = iconInfo;
            if (isOpen && freshRect) {
                actorSession.windowRect = freshRect;
                if (actorSession.direction === MorphDirection.OPEN) {
                    actorSession.physics.updateTargetBoundsOnly(freshRect);
                    this._hideWindowActor(actor);
                } else if (kind === 'unminimize') {
                    actorSession.direction = MorphDirection.OPEN;
                    actorSession.handedOff = false;
                    actorSession.handoffElapsed = 0;
                    this._ensureCardVisible(actorSession);
                    this._hideWindowActor(actor);
                    actorSession.physics.retarget(freshRect, MorphDirection.OPEN, this._readPhysicsConfig());
                }
            } else if (!isOpen) {
                actorSession.windowRect = freshRect ?? actorSession.windowRect;
                actorSession.direction = MorphDirection.CLOSE;
                actorSession.handedOff = false;
                this._ensureCardVisible(actorSession);
                this._hideWindowActor(actor);
                actorSession.physics.retarget(iconInfo, MorphDirection.CLOSE, this._readPhysicsConfig());
            }
            return;
        }

        // 2. Otherwise, check if there is a pending click-card waiting for this app's first window
        const pending = (isOpen && normId) ? this._pendingByApp.get(normId) : null;
        if (pending && !pending.finished) {
            this._pendingByApp.delete(normId);
            pending.actor = alive ? actor : null;
            pending.metaWindow = metaWindow;
            pending.iconInfo = iconInfo;
            if (alive)
                this._sessionByActor.set(actor, pending);

            if (freshRect) {
                pending.windowRect = freshRect;
                if (pending.direction === MorphDirection.OPEN) {
                    pending.physics.updateTargetBoundsOnly(freshRect);
                    this._hideWindowActor(actor);
                } else {
                    try {
                        metaWindow.minimize();
                    } catch (_e) {}
                }
            }
            return;
        }

        // 3. Create an independent session for this window (even if 4 other consoles are opening!)
        const windowRect = freshRect ?? this._lastWindowRects.get(normId);
        if (!windowRect) {
            if (alive)
                actor.opacity = 255;
            return;
        }

        if (alive)
            this._hideWindowActor(actor);

        this._createSession({
            normId,
            app,
            iconInfo,
            windowRect,
            direction,
            actor: alive ? actor : null,
            metaWindow,
        });
    }

    _createSession({ normId, app, iconInfo, windowRect, direction, actor, metaWindow }) {
        const isOpening = direction === MorphDirection.OPEN;
        const startRect = isOpening ? iconInfo : windowRect;
        const targetRect = isOpening ? windowRect : iconInfo;
        const cfg = this._readPhysicsConfig();

        const card = new MorphCard({
            app,
            iconGicon: iconInfo.iconGicon,
            iconSize: Math.min(iconInfo.width, iconInfo.height),
        });

        const physics = new InterruptibleMorphPhysics({
            startRect,
            targetRect,
            direction,
            config: cfg,
            recordedProfile: normId ? (this._recordedProfiles.get(normId) ?? null) : null,
        });


        const session = {
            normId,
            app,
            actor,
            metaWindow,
            iconInfo,
            windowRect: { ...windowRect },
            direction,
            card,
            physics,
            handoffRatio: cfg.handoffRatio,
            handedOff: false,
            handoffElapsed: 0,
            lastRect: { ...startRect },
            lastTrapezoid: { topScaleX: 1, bottomScaleX: 1, waveFront: 1, pitchZ: 0 },
            windowTrapezoidEffect: null,
            hiddenRenderer: null,
            finished: false,
            posSignalId: 0,
            sizeSignalId: 0,
        };

        if (metaWindow) {
            const syncBounds = () => {
                if (session.finished)
                    return;
                const r = this._getFrameRect(metaWindow);
                if (r) {
                    session.windowRect = r;
                    if (normId)
                        this._lastWindowRects.set(normId, { ...r });
                    if (session.direction === MorphDirection.OPEN)
                        session.physics.updateTargetBoundsOnly(r);
                }
            };
            session.posSignalId = metaWindow.connect('position-changed', syncBounds);
            session.sizeSignalId = metaWindow.connect('size-changed', syncBounds);
        }

        this._sessions.add(session);
        if (actor)
            this._sessionByActor.set(actor, session);

        if (actor)
            this._morphsByActor.set(actor, session);

        if (iconInfo.renderer) {
            this._hideDockRenderer(iconInfo.renderer);
            session.hiddenRenderer = iconInfo.renderer;
        }

        const initial = physics.step(0);
        card.renderFrame({
            rect: initial.rect,
            iconProgress: initial.iconProgress,
            trapezoid: initial.trapezoid,
            isOpening,
        });

        return session;
    }

    _onFrame() {
        if (!this._enabled)
            return;

        const now = GLib.get_monotonic_time();
        const dt = clamp((now - this._lastTickUs) / 1_000_000, 0, MAX_FRAME_DT);
        this._lastTickUs = now;
        if (dt <= 0)
            return;

        for (const session of [...this._sessions]) {
            if (session.finished)
                continue;

            const state = session.physics.step(dt);
            session.lastRect = state.rect;
            session.lastTrapezoid = state.trapezoid;
            const isOpening = session.direction === MorphDirection.OPEN;

            const currentHandoff = clamp(this._settings.get_double('handoff-ratio'), 0.2, 0.98);
            const readyForHandoff = currentHandoff >= 0.96
                ? state.done
                : state.progress >= currentHandoff;

            if (isOpening && !session.handedOff &&
                readyForHandoff && this._isActorAlive(session.actor)) {
                this._performHandoff(session);
            }


            if (session.handedOff && this._isActorAlive(session.actor)) {
                session.handoffElapsed += dt;
                const alpha = clamp(session.handoffElapsed / HANDOFF_FADE_SECONDS, 0, 1);
                this._applyWindowFrame(session, state.rect, state.trapezoid, 255);
            } else if (session.card) {
                session.card.renderFrame({
                    rect: state.rect,
                    iconProgress: state.iconProgress,
                    trapezoid: state.trapezoid,
                    isOpening,
                });
            }

            const canFinish = !isOpening || session.handedOff || !session.actor;
            if (state.done && canFinish)
                this._finishSession(session, isOpening);
        }

        for (let i = this._wobblingIcons.length - 1; i >= 0; i--) {
            const w = this._wobblingIcons[i];
            w.elapsed += dt;
            if (!this._isActorAlive(w.actor) || w.elapsed >= w.duration) {
                if (this._isActorAlive(w.actor)) {
                    w.actor.rotation_angle_z = 0;
                    w.actor.set_scale(1, 1);
                }
                this._wobblingIcons.splice(i, 1);
                continue;
            }
            const t = w.elapsed / w.duration;
            const decay = Math.exp(-5.5 * t);
            const angle = -16 * decay * Math.sin(t * Math.PI * 3.5);
            const squash = 1 - 0.16 * decay * Math.cos(t * Math.PI * 3.0);
            w.actor.set_pivot_point(0.5, 0.5);
            w.actor.rotation_angle_z = angle;
            w.actor.set_scale(squash, 2 - squash);
        }
    }

    _performHandoff(session) {
        session.handedOff = true;
        session.handoffElapsed = 0;

        if (session.card) {
            session.card.dispose();
            session.card = null;
        }

        const actor = session.actor;
        if (!this._isActorAlive(actor))
            return;

        if (!session.windowTrapezoidEffect) {
            session.windowTrapezoidEffect = new TrapezoidDeformEffect();
            actor.add_effect(session.windowTrapezoidEffect);
        }

        actor.show();
        actor.opacity = 0;
        this._applyWindowFrame(session, session.lastRect, session.lastTrapezoid, 0);
    }

        _applyWindowFrame(session, rect, trapezoid, opacity) {
        const actor = session.actor;
        if (!this._isActorAlive(actor))
            return;

        const target = this._getFrameRect(session.metaWindow) ?? session.windowRect;
        if (!target || target.width <= 0 || target.height <= 0)
            return;

        const scaleX = Math.max(MIN_SCALE, rect.width / target.width);
        const scaleY = Math.max(MIN_SCALE, rect.height / target.height);

        actor.set_pivot_point(0, 0);
        actor.set_scale(scaleX, scaleY);
        actor.set_translation(rect.x - target.x, rect.y - target.y, 0);
        actor.opacity = 255;

        if (session.windowTrapezoidEffect) {
            session.windowTrapezoidEffect.setShape({
                ...trapezoid,
                height: Math.max(1, target.height),
            });
        }
    }

    _ensureCardVisible(session) {
        if (session.windowTrapezoidEffect && this._isActorAlive(session.actor)) {
            try {
                session.actor.remove_effect(session.windowTrapezoidEffect);
            } catch (_e) {}
            session.windowTrapezoidEffect = null;
        }

        if (!session.card) {
            session.card = new MorphCard({
                app: session.app,
                iconGicon: session.iconInfo.iconGicon,
                iconSize: Math.min(session.iconInfo.width, session.iconInfo.height),
            });
        }
    }

    _finishSession(session, restoreWindow) {
        if (session.finished)
            return;
        session.finished = true;

        if (session.metaWindow) {
            if (session.posSignalId)
                session.metaWindow.disconnect(session.posSignalId);
            if (session.sizeSignalId)
                session.metaWindow.disconnect(session.sizeSignalId);
        }

        if (session.card) {
            session.card.dispose();
            session.card = null;
        }

        if (session.hiddenRenderer) {
            this._showDockRenderer(session.hiddenRenderer);
            session.hiddenRenderer = null;
        }

        this._sessions.delete(session);
        if (session.normId && this._pendingByApp.get(session.normId) === session)
            this._pendingByApp.delete(session.normId);


        if (this._isActorAlive(session.actor)) {
            if (session.windowTrapezoidEffect) {
                try {
                    session.actor.remove_effect(session.windowTrapezoidEffect);
                } catch (_e) {}
                session.windowTrapezoidEffect = null;
            }
            if (restoreWindow) {
                session.actor.opacity = 255;
                session.actor.set_scale(1, 1);
                session.actor.set_translation(0, 0, 0);
                session.actor.show();
            }
        }
    }

    _hideWindowActor(actor) {
        if (!this._isActorAlive(actor))
            return;
        try {
            actor.opacity = 0;
        } catch (_e) {}
    }

    _completeBuiltinTransition(kind, actor) {
        const wm = Main.wm;
        const map = {
            map: [wm._mapping, wm._mapWindowDone],
            unminimize: [wm._unminimizing, wm._unminimizeWindowDone],
            minimize: [wm._minimizing, wm._minimizeWindowDone],
            destroy: [wm._destroying, wm._destroyWindowDone],
        };
        const pair = map[kind];
        if (pair && pair[0]?.has?.(actor) && typeof pair[1] === 'function')
            pair[1].call(wm, global.window_manager, actor);
    }

    _hideDockRenderer(renderer) {
        let entry = this._hiddenRenderers.get(renderer);
        if (entry) {
            entry.count++;
            return;
        }
        const origOpacity = renderer.opacity ?? 255;
        const handlerId = renderer.connect('notify::opacity', () => {
            if (renderer.opacity !== 0)
                renderer.opacity = 0;
        });
        renderer.opacity = 0;
        this._hiddenRenderers.set(renderer, { count: 1, handlerId, origOpacity });
    }

    _showDockRenderer(renderer) {
        const entry = this._hiddenRenderers.get(renderer);
        if (!entry)
            return;
        entry.count--;
        if (entry.count > 0)
            return;
        this._hiddenRenderers.delete(renderer);
        try {
            renderer.disconnect(entry.handlerId);
            renderer.opacity = entry.origOpacity || 255;
            if (this._isActorAlive(renderer)) {
                renderer.set_pivot_point(0.5, 0.5);
                this._wobblingIcons.push({ actor: renderer, elapsed: 0, duration: 0.38 });
            }
        } catch (_e) {}
    }



    _restoreAllDockIcons() {
        for (const [renderer, entry] of this._hiddenRenderers.entries()) {
            try {
                renderer.disconnect(entry.handlerId);
                renderer.opacity = entry.origOpacity || 255;
            } catch (_e) {}
        }
        this._hiddenRenderers.clear();
    }

    _isActorAlive(actor) {
        if (!actor || this._deadActors.has(actor))
            return false;
        try {
            return !actor.is_destroyed();
        } catch (_e) {
            return false;
        }
    }

    _getFrameRect(metaWindow) {
        try {
            const r = metaWindow?.get_frame_rect();
            if (r && r.width > 0 && r.height > 0)
                return { x: r.x, y: r.y, width: r.width, height: r.height };
        } catch (_e) {}
        return null;
    }
}

