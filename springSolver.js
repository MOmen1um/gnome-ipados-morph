// springSolver.js — clean, interruptible spring physics for window rect,
// top-down unfurl, and icon bounce.

export const MorphDirection = Object.freeze({
    OPEN: 'open',
    CLOSE: 'close',
});

const EDGE_NAMES = Object.freeze(['left', 'top', 'right', 'bottom']);
const MAX_SUBSTEP_SECONDS = 1 / 240;
const POSITION_EPSILON = 0.25;
const VELOCITY_EPSILON = 1.5;

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

class PixelSpring {
    constructor(initialValue, stiffness, damping) {
        this.value = initialValue;
        this.target = initialValue;
        this.velocity = 0;
        this.stiffness = stiffness;
        this.damping = damping;
        this.delayRemaining = 0;
    }

    setTarget(newTarget, { stiffness, damping, delaySeconds = 0 } = {}) {
        this.target = newTarget;
        if (stiffness !== undefined)
            this.stiffness = stiffness;
        if (damping !== undefined)
            this.damping = damping;
        this.delayRemaining = Math.max(0, delaySeconds);
    }

    step(dt) {
        if (this.delayRemaining > 0) {
            this.delayRemaining -= dt;
            if (this.delayRemaining > 0)
                return;
        }

        const displacement = this.value - this.target;
        const acceleration = -this.stiffness * displacement - this.damping * this.velocity;
        this.velocity += acceleration * dt;
        this.value += this.velocity * dt;
    }

    isSettled(posEps = POSITION_EPSILON, velEps = VELOCITY_EPSILON) {
        return Math.abs(this.value - this.target) <= posEps &&
            Math.abs(this.velocity) <= velEps;
    }
}

export class InterruptibleMorphPhysics {
    constructor({ startRect, targetRect, direction, config }) {
        this.direction = direction;
        this.startRect = { ...startRect };
        this.targetRect = { ...targetRect };
        this._cfg = { ...config };

        const baseDamping = Math.max(config.damping, 2.02 * Math.sqrt(config.stiffness));
        this._edges = {
            left: new PixelSpring(startRect.x, config.stiffness, baseDamping),
            top: new PixelSpring(startRect.y, config.stiffness, baseDamping),
            right: new PixelSpring(startRect.x + startRect.width, config.stiffness, baseDamping),
            bottom: new PixelSpring(startRect.y + startRect.height, config.stiffness, baseDamping),
        };

        const iconStiffness = config.stiffness * config.speedMultiplier * 1.4;
        const iconDamping = 0.56 * 2.0 * Math.sqrt(iconStiffness);
        this._iconSpring = new PixelSpring(
            direction === MorphDirection.OPEN ? 0 : 1,
            iconStiffness,
            iconDamping
        );

        this._applyEdgeTargets(targetRect, direction, true);
    }

    retarget(newTargetRect, newDirection, newConfig = null) {
        if (newConfig)
            this._cfg = { ...newConfig };

        this.direction = newDirection;
        this.targetRect = { ...newTargetRect };
        this._applyEdgeTargets(newTargetRect, newDirection, false);

        const iconStiffness = this._cfg.stiffness * this._cfg.speedMultiplier * 1.4;
        const iconDamping = 0.56 * 2.0 * Math.sqrt(iconStiffness);
        this._iconSpring.setTarget(newDirection === MorphDirection.OPEN ? 1 : 0, {
            stiffness: iconStiffness,
            damping: iconDamping,
            delaySeconds: 0,
        });
    }

    updateTargetBoundsOnly(freshRect) {
        this.targetRect = { ...freshRect };
        this._edges.left.target = freshRect.x;
        this._edges.top.target = freshRect.y;
        this._edges.right.target = freshRect.x + freshRect.width;
        this._edges.bottom.target = freshRect.y + freshRect.height;
    }

    _applyEdgeTargets(rect, direction, isInitial) {
        const isOpening = direction === MorphDirection.OPEN;
        const k = this._cfg.stiffness * this._cfg.speedMultiplier;

        const topStiffness = isOpening ? k * 2.15 : k * 0.88;
        const bottomStiffness = isOpening ? k * 0.88 : k * 2.00;
        const sideStiffness = k * 1.12;

        const topDamping = 2.02 * Math.sqrt(topStiffness);
        const bottomDamping = (isOpening ? 2.22 : 2.02) * Math.sqrt(bottomStiffness);
        const sideDamping = (isOpening ? 2.15 : 2.02) * Math.sqrt(sideStiffness);
        const lagSec = this._cfg.cornerLagMs / 1000;
        const lag = isInitial ? lagSec : lagSec * 0.45;

        this._edges.top.setTarget(rect.y, {
            stiffness: topStiffness,
            damping: topDamping,
            delaySeconds: isOpening ? 0 : lag,
        });
        this._edges.bottom.setTarget(rect.y + rect.height, {
            stiffness: bottomStiffness,
            damping: bottomDamping,
            delaySeconds: isOpening ? lag * 1.15 : 0,
        });
        this._edges.left.setTarget(rect.x, {
            stiffness: sideStiffness,
            damping: sideDamping,
            delaySeconds: isOpening ? lag * 0.55 : 0,
        });
        this._edges.right.setTarget(rect.x + rect.width, {
            stiffness: sideStiffness,
            damping: sideDamping,
            delaySeconds: isOpening ? lag * 0.55 : 0,
        });
    }

    step(dtSeconds) {
        const dt = clamp(dtSeconds, 0, 0.05);
        const substeps = Math.max(1, Math.ceil(dt / MAX_SUBSTEP_SECONDS));
        const h = dt / substeps;

        for (let i = 0; i < substeps; i++) {
            for (const name of EDGE_NAMES)
                this._edges[name].step(h);
            this._iconSpring.step(h);
        }

        const rect = this.getRect();
        const progress = this.getProgress();
        const done = EDGE_NAMES.every(name => this._edges[name].isSettled()) &&
            this._iconSpring.isSettled(0.005, 0.02);

        return {
            rect,
            progress,
            iconProgress: clamp(this._iconSpring.value, 0, 1),
            trapezoid: this.getTrapezoidParams(),
            done,
        };
    }

    getRect() {
        const left = this._edges.left.value;
        const top = this._edges.top.value;
        const right = this._edges.right.value;
        const bottom = this._edges.bottom.value;

        return {
            x: left,
            y: top,
            width: Math.max(1, right - left),
            height: Math.max(1, bottom - top),
        };
    }

    getProgress() {
        const spanLeft = Math.abs(this.targetRect.x - this.startRect.x);
        const spanTop = Math.abs(this.targetRect.y - this.startRect.y);
        const spanRight = Math.abs((this.targetRect.x + this.targetRect.width) - (this.startRect.x + this.startRect.width));
        const spanBottom = Math.abs((this.targetRect.y + this.targetRect.height) - (this.startRect.y + this.startRect.height));
        const totalSpan = spanLeft + spanTop + spanRight + spanBottom;
        if (totalSpan < 4)
            return 1;

        const r = this.getRect();
        const curSpan = Math.abs(r.x - this.startRect.x) +
            Math.abs(r.y - this.startRect.y) +
            Math.abs((r.x + r.width) - (this.startRect.x + this.startRect.width)) +
            Math.abs((r.y + r.height) - (this.startRect.y + this.startRect.height));

        return clamp(curSpan / totalSpan, 0, 1);
    }


    getTrapezoidParams() {
        const progress = this.getProgress();
        const isOpening = this.direction === MorphDirection.OPEN;

        const iconRect = isOpening ? this.startRect : this.targetRect;
        const winRect = isOpening ? this.targetRect : this.startRect;

        const iconCenterX = iconRect.x + iconRect.width * 0.5;
        const winCenterX = winRect.x + winRect.width * 0.5;
        const normOffsetX = clamp((iconCenterX - winCenterX) / Math.max(300, winRect.width * 0.6), -1, 1);

        // Mirror the peak curve so OPEN shows its strongest trapezoid when the window is already large!
        const shapedProgress = isOpening
            ? Math.pow(progress, 1.45)
            : Math.pow(progress, 0.72);
        const peakCurve = Math.sin(shapedProgress * Math.PI);

        const leanDeg = -normOffsetX * this._cfg.leanAngle * peakCurve;
        const taper = this._cfg.taperAmount * peakCurve;
        const topScaleX = 1.0;
        const bottomScaleX = clamp(1.0 - taper, 0.32, 1.0);
        const waveFront = isOpening ? progress : 1.0 - progress;
        const pitchZ = 24.0 * peakCurve;

        return { topScaleX, bottomScaleX, waveFront, pitchZ, leanDeg, normOffsetX };
    }
}
