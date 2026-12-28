// dockCache.js — fast O(1) lookup and caching for Dash2Dock Animated icons
// Avoids expensive stage picking and tree walks on every click.

import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const DOCK_CONTAINER_NAMES = new Set(['dashtodockContainer', 'd2daDock']);
const DOCK_MARKER_NAMES = ['DockRenderArea', 'd2daItemContainer', 'd2daDockIcon'];
const FALLBACK_ICON_SIZE = 48;

function isActorAlive(actor) {
    if (!actor)
        return false;
    if (typeof actor.is_destroyed === 'function') {
        try {
            return !actor.is_destroyed();
        } catch (_e) {
            return false;
        }
    }
    return true;
}

function getChildrenSafe(actor) {
    try {
        return actor.get_children?.() ?? [];
    } catch (_e) {
        return [];
    }
}

function normalizeAppId(rawId) {
    return String(rawId ?? '').trim().toLowerCase().replace(/\.desktop$/, '');
}

export class DockIconCache {
    constructor() {
        this._dockActor = null;
        this._entriesById = new Map();
        this._lastRebuildTime = 0;
    }

    clear() {
        this._dockActor = null;
        this._entriesById.clear();
        this._lastRebuildTime = 0;
    }

    _findDockActor() {
        if (isActorAlive(this._dockActor) && this._dockActor.get_parent?.())
            return this._dockActor;

        const uiGroup = Main.layoutManager.uiGroup;
        for (const child of getChildrenSafe(uiGroup)) {
            if (isActorAlive(child) && DOCK_CONTAINER_NAMES.has(child.name)) {
                this._dockActor = child;
                return child;
            }
        }

        const marker = this._findByName(uiGroup, DOCK_MARKER_NAMES, 6);
        if (marker) {
            let top = marker;
            let parent = top.get_parent?.();
            while (parent && parent !== uiGroup) {
                top = parent;
                parent = top.get_parent?.();
            }
            if (top !== uiGroup) {
                this._dockActor = top;
                return top;
            }
        }

        this._dockActor = null;
        return null;
    }

    _findByName(node, names, depth) {
        if (!isActorAlive(node) || depth < 0)
            return null;
        if (names.includes(node.name))
            return node;
        for (const child of getChildrenSafe(node)) {
            const found = this._findByName(child, names, depth - 1);
            if (found)
                return found;
        }
        return null;
    }

    rebuild(force = false) {
        const now = Date.now();
        if (!force && this._entriesById.size > 0 && (now - this._lastRebuildTime) < 400)
            return;

        this._entriesById.clear();
        const dock = this._findDockActor();
        if (!dock)
            return;

        this._collectItems(dock, 0);
        this._lastRebuildTime = now;
    }

    _collectItems(node, depth) {
        if (!isActorAlive(node) || depth > 8)
            return;

        const app = node.app ?? node._appwell?.app ?? node.child?.app ?? null;
        if (app) {
            const renderer = node._renderer ?? node.child?._renderer ?? node._iconActor ?? node;
            const rawId = app.get_id?.() ?? app.id ?? '';
            const normId = normalizeAppId(rawId);
            if (normId) {
                this._entriesById.set(normId, {
                    app,
                    appId: rawId,
                    normId,
                    container: node,
                    renderer: isActorAlive(renderer) ? renderer : node,
                });
            }
            return;
        }

        for (const child of getChildrenSafe(node))
            this._collectItems(child, depth + 1);
    }

    _readEntryGeometry(entry) {
        const target = isActorAlive(entry.renderer) ? entry.renderer : entry.container;
        if (!isActorAlive(target))
            return null;

        try {
            const [x, y] = target.get_transformed_position();
            const [width, height] = target.get_transformed_size();
            if (![x, y, width, height].every(Number.isFinite) || width < 8 || height < 8)
                return null;

            let iconGicon = null;
            try {
                const icon = entry.app.get_icon?.();
                if (icon && (icon instanceof Gio.Icon || typeof icon.to_string === 'function'))
                    iconGicon = icon;
            } catch (_e) {}

            return {
                found: true,
                app: entry.app,
                appId: entry.appId,
                container: entry.container,
                renderer: entry.renderer,
                x,
                y,
                width,
                height,
                iconGicon,
            };
        } catch (_e) {
            return null;
        }
    }

    findAtScreenPoint(x, y, padding = 10) {
        const dock = this._findDockActor();
        if (!dock || dock.visible === false)
            return null;

        // Fast bounding-box rejection before checking individual icons
        try {
            const [dx, dy] = dock.get_transformed_position();
            const [dw, dh] = dock.get_transformed_size();
            if (x < dx - padding || x > dx + dw + padding ||
                y < dy - padding || y > dy + dh + padding)
                return null;
        } catch (_e) {}

        this.rebuild(false);

        for (const pass of [0, 1]) {
            if (pass === 1)
                this.rebuild(true);

            for (const entry of this._entriesById.values()) {
                const info = this._readEntryGeometry(entry);
                if (!info)
                    continue;

                if (x >= info.x - padding && x <= info.x + info.width + padding &&
                    y >= info.y - padding && y <= info.y + info.height + padding)
                    return info;
            }
        }

        return null;
    }

    findForWindow(metaWindow) {
        const tracker = Shell.WindowTracker.get_default();
        const windowApp = tracker.get_window_app(metaWindow);
        const appId = windowApp?.get_id?.() ?? metaWindow.get_wm_class?.() ?? '';
        const normId = normalizeAppId(appId);

        this.rebuild(false);

        let entry = normId ? this._entriesById.get(normId) : null;
        if (!entry || !isActorAlive(entry.container)) {
            this.rebuild(true);
            entry = normId ? this._entriesById.get(normId) : null;
        }

        if (entry) {
            const info = this._readEntryGeometry(entry);
            if (info)
                return info;
        }

        const monitorIndex = metaWindow.get_monitor?.() ?? 0;
        const monitor = Main.layoutManager.monitors[monitorIndex] ?? Main.layoutManager.primaryMonitor;
        let iconGicon = null;
        try {
            iconGicon = windowApp?.get_icon?.() ?? null;
        } catch (_e) {}

        return {
            found: false,
            app: windowApp,
            appId,
            container: null,
            renderer: null,
            x: Math.round(monitor.x + (monitor.width - FALLBACK_ICON_SIZE) / 2),
            y: Math.round(monitor.y + monitor.height - FALLBACK_ICON_SIZE),
            width: FALLBACK_ICON_SIZE,
            height: FALLBACK_ICON_SIZE,
            iconGicon,
        };
    }
}
