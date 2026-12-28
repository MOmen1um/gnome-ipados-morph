// trapezoidEffect.js — smooth iOS-style vertical stretch + position-aware lean.

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';

export const TrapezoidDeformEffect = GObject.registerClass({
    GTypeName: 'IpadosLeafPerspectiveEffect',
}, class TrapezoidDeformEffect extends Clutter.DeformEffect {
    _init() {
        super._init();
        this.set_n_tiles(2, 16);

        this._bottomScaleX = 1.0;
        this._leanShiftPx = 0.0;
        this._pitchZ = 0.0;
    }

    setShape({ bottomScaleX = 1.0, leanDeg = 0.0, pitchZ = 0.0, height = 100 }) {
        this._bottomScaleX = Math.max(0.32, Math.min(1.0, bottomScaleX));
        const rad = (leanDeg * Math.PI) / 180;
        this._leanShiftPx = Math.tan(rad) * Math.min(height, 450) * 0.42;
        this._pitchZ = pitchZ;
        this.invalidate();
    }



    vfunc_deform_vertex(width, height, vertex) {
        const u = vertex.tx; // 0 = left, 1 = right
        const v = vertex.ty; // 0 = top, 1 = bottom

        // Smooth ease curve along vertical axis (top stays full width, bottom tapers gently)
        const vEase = v * v * (3.0 - 2.0 * v);
        const scaleX = 1.0 + (this._bottomScaleX - 1.0) * vEase;

        // Top shifts slightly away from icon while bottom anchors toward icon (iOS 27 lean)
        const skewOffset = (0.5 - v) * this._leanShiftPx;

        const centeredX = (u - 0.5) * width;
        vertex.x = width * 0.5 + centeredX * scaleX + skewOffset;
        vertex.y = v * height;
        vertex.z += (1.0 - v) * this._pitchZ;
    }
});
