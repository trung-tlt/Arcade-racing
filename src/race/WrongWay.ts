export interface WrongWayConfig {
  /** Warn when the car's heading dot the road's direction is below this (-1 = straight back). */
  againstDot: number;
  /** Clear the warning once it is above this: the gap stops the banner flickering around side-on. */
  clearDot: number;
  /** The car must face the wrong way this long first, so a spin that carries on round does not flash it. */
  holdSec: number;
}

/**
 * Tells a player who is facing back down the lap. It goes by heading, not velocity: a car stopped after a spin needs
 * the warning too, and backing away from a wall while facing forward does not.
 */
export class WrongWayWatch {
  private againstSec = 0;
  private warning = false;

  constructor(private readonly cfg: WrongWayConfig) {}

  /** `headingDot`: car forward · road tangent on the ground plane. `active` false (countdown, wreck, finish) resets. */
  update(dt: number, headingDot: number, active: boolean): boolean {
    if (!active || headingDot > this.cfg.clearDot) {
      this.againstSec = 0;
      this.warning = false;
    } else if (headingDot < this.cfg.againstDot) {
      this.againstSec += dt;
      if (this.againstSec >= this.cfg.holdSec) this.warning = true;
    } else {
      this.againstSec = 0;
    }
    return this.warning;
  }
}
