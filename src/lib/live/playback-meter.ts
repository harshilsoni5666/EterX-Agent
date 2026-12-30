import { isAppVisible, subscribeAppVisibility } from '../app-visibility';

/**
 * Drive only the playback meter. Audio and transport have their own clocks.
 * A visible desktop overlay can still need samples when its owner has no
 * animation frames. Use the overlay's update period in that case.
 */
export class PlaybackMeter {
  private cancel: (() => void) | null = null;

  get running() { return this.cancel !== null; }

  start(sample: () => void, periodMs?: number) {
    if (this.running) return;
    let frame: number | null = null;
    let timer: number | null = null;
    let stopped = false;
    const clear = () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      if (timer !== null) window.clearTimeout(timer);
      frame = timer = null;
    };
    const tick = () => {
      frame = timer = null;
      if (stopped) return;
      sample();
      // A sample can synchronously stop or replace this session.
      if (stopped) return;
      if (periodMs !== undefined || !isAppVisible()) {
        timer = window.setTimeout(tick, periodMs ?? 50);
      } else {
        frame = window.requestAnimationFrame(tick);
      }
    };
    const unsubscribe = periodMs === undefined ? subscribeAppVisibility(() => {
      clear();
      tick();
    }) : undefined;
    this.cancel = () => {
      stopped = true;
      clear();
      unsubscribe?.();
    };
    tick();
  }

  stop() {
    this.cancel?.();
    this.cancel = null;
  }
}
