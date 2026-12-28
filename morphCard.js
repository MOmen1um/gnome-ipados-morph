// morphCard.js — hardware-accelerated morphing card using TrapezoidDeformEffect.
// Avoids per-frame CSS/Cairo updates for smooth performance on low-end iGPUs.

import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { TrapezoidDeformEffect } from './trapezoidEffect.js';

const CARD_BG_COLOR = 'rgba(14, 14, 17, 0.96)';
const CARD_RADIUS_PX = 14;
const ICON_FADE_THRESHOLD = 0.58;
const ICON_MAX_SCALE = 1.32;
const MIN_ICON_SIZE = 16;

function clamp01(value) {
    return Math.max(0, Math.min(1, value));
}

function smoothstep(t) {
    const x = clamp01(t);
    return x * x * (3 - 2 * x);
}

function createAppIconActor(app, iconGicon, size) {
    const isGIcon = iconGicon &&
        ((Gio.Icon && iconGicon instanceof Gio.Icon) || typeof iconGicon.to_string === 'function');

    if (isGIcon) {
        return new St.Icon({
            name: 'ipadosMorphCardIcon',
            gicon: iconGicon,
            icon_size: size,
            reactive: false,
        });
    }

    if (app && typeof app.create_icon_texture === 'function') {
        try {
            const actor = app.create_icon_texture(size);
            if (actor) {
                actor.reactive = false;
                return actor;
            }
        } catch (_e) {}
    }

    return new St.Icon({
        name: 'ipadosMorphCardIcon',
        icon_name: 'application-x-executable',
        icon_size: size,
        reactive: false,
    });
}

export const MorphCard = GObject.registerClass({
    GTypeName: 'IpadosMorphCardV2',
}, class MorphCard extends St.Widget {
    _init({ app, iconGicon, iconSize }) {
        super._init({
            name: 'ipadosMorphCardV2',
            reactive: false,
            clip_to_allocation: false,
            style: `background-color: ${CARD_BG_COLOR}; border-radius: ${CARD_RADIUS_PX}px;`,
        });

        this._disposed = false;
        this._iconBaseSize = Math.max(MIN_ICON_SIZE, Math.round(iconSize));
        this._iconActor = createAppIconActor(app, iconGicon, this._iconBaseSize);
        this._iconActor.set_pivot_point(0.5, 0.5);
        this.add_child(this._iconActor);

        this._trapezoidEffect = new TrapezoidDeformEffect();
        this.add_effect(this._trapezoidEffect);

        this.connect('destroy', () => {
            this._disposed = true;
        });

        Main.uiGroup.add_child(this);
        Main.uiGroup.set_child_above_sibling(this, null);
    }

    renderFrame({ rect, iconProgress, trapezoid, isOpening }) {
        if (this._disposed)
            return;

        this.set_position(rect.x, rect.y);
        this.set_size(Math.max(1, rect.width), Math.max(1, rect.height));
        this._trapezoidEffect.setShape({
            ...trapezoid,
            height: Math.max(1, rect.height),
        });

        const rawFade = isOpening
            ? iconProgress / ICON_FADE_THRESHOLD
            : (1 - iconProgress) / ICON_FADE_THRESHOLD;
        const eased = smoothstep(rawFade);
        const opacityFactor = isOpening ? 1 - eased : eased;
        const scale = isOpening
            ? 1 + (ICON_MAX_SCALE - 1) * eased
            : ICON_MAX_SCALE - (ICON_MAX_SCALE - 1) * eased;
        const jumpOffsetY = isOpening ? -10 * Math.sin(eased * Math.PI) : 0;

        // Inertial rotational wobble on the icon itself (leaves the window calm)
        const dirSign = (trapezoid.normOffsetX ?? 0) >= 0 ? -1 : 1;
        const wobbleAngle = dirSign * 14 * Math.sin(iconProgress * Math.PI * 2.4) * (1 - iconProgress * 0.65);

        this._iconActor.opacity = Math.round(255 * opacityFactor);
        this._iconActor.set_scale(scale, scale);
        this._iconActor.rotation_angle_z = wobbleAngle;
        this._iconActor.set_position(
            (rect.width - this._iconBaseSize) / 2,
            (rect.height - this._iconBaseSize) / 2 + jumpOffsetY
        );
    }

    dispose() {
        if (this._disposed)
            return;
        this._disposed = true;
        try {
            this.remove_effect(this._trapezoidEffect);
            this.destroy();
        } catch (_e) {}
    }
});
