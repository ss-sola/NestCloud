export type PlaybackState = 'running' | 'succeeded' | 'failed' | 'neutral';
export interface PlaybackStep {
  id?: string;
  number: number;
  visualId: string;
  edgeId?: string;
  startMs: number;
  durationMs: number;
  label: string;
  outcome: Exclude<PlaybackState, 'running'>;
}
export interface PlaybackFrame<T extends PlaybackStep = PlaybackStep> {
  activeStep?: T;
  nodeStates: ReadonlyMap<string, PlaybackState>;
  edgeStates: ReadonlyMap<string, PlaybackState>;
  elapsedMs: number;
  totalMs: number;
  index: number;
  playing: boolean;
}
interface PlaybackOptions<T extends PlaybackStep> {
  steps: readonly T[];
  onFrame: (frame: PlaybackFrame<T>) => void;
  onLocate?: (step: T) => void;
}
interface Boundary {
  at: number;
  start: number;
  index: number;
  ending: boolean;
}

const MAX_TIMER_MS = 2_147_483_647;

// 合并成一个视觉节点的多次调用可能重叠，最后一次返回后才显示执行结果。
class PlaybackStates {
  readonly values = new Map<string, PlaybackState>();
  private readonly running = new Map<string, number>();

  update(id: string, ending: boolean, outcome: PlaybackStep['outcome']) {
    const count = (this.running.get(id) ?? 0) + (ending ? -1 : 1);
    if (count > 0) {
      this.running.set(id, count);
      this.values.set(id, 'running');
    } else {
      this.running.delete(id);
      this.values.set(id, outcome);
    }
  }

  clear() {
    this.running.clear();
    this.values.clear();
  }
}

/** 自动回放只处理本帧新跨越的起止点。手动跳转按原调用顺序区分同一时刻的记录。 */
export class PlaybackTimeline<T extends PlaybackStep = PlaybackStep> {
  private readonly marks: Boundary[] = [];
  private readonly nodes = new PlaybackStates();
  private readonly edges = new PlaybackStates();
  private readonly starts: number[];
  private position = 0;
  private active = -1;
  private elapsed = 0;
  private manual = false;
  readonly totalMs: number;

  constructor(readonly steps: readonly T[]) {
    const origin = steps.reduce((time, step) => Math.min(time, step.startMs), Infinity);
    this.starts = steps.map((step, index) => {
      const start = step.startMs - origin;
      const duration = Number.isFinite(step.durationMs) ? Math.max(0, step.durationMs) : 0;
      this.marks.push(
        { at: start, start, index, ending: false },
        { at: start + duration, start, index, ending: true },
      );
      return start;
    });
    this.marks.sort(
      (a, b) =>
        a.at - b.at ||
        a.start - b.start ||
        a.index - b.index ||
        Number(a.ending) - Number(b.ending),
    );
    this.totalMs = this.marks.at(-1)?.at ?? 0;
  }

  get nextMs() {
    return this.marks[this.position]?.at;
  }

  frame(playing = false): PlaybackFrame<T> {
    return {
      index: this.active,
      activeStep: this.steps[this.active],
      playing,
      elapsedMs: this.elapsed,
      totalMs: this.totalMs,
      nodeStates: this.nodes.values,
      edgeStates: this.edges.values,
    };
  }

  advance(elapsedMs: number, manualIndex?: number) {
    if (this.manual || manualIndex !== undefined || elapsedMs < this.elapsed) this.reset();
    this.manual = manualIndex !== undefined;
    this.elapsed = Math.max(0, Math.min(elapsedMs, this.totalMs));
    while (this.position < this.marks.length) {
      const mark = this.marks[this.position];
      if (mark.at > this.elapsed) break;
      if (manualIndex !== undefined && mark.start === this.elapsed && mark.index > manualIndex)
        break;
      this.position++;
      const step = this.steps[mark.index];
      if (!mark.ending) this.active = mark.index;
      this.nodes.update(step.visualId, mark.ending, step.outcome);
      if (step.edgeId) this.edges.update(step.edgeId, mark.ending, step.outcome);
    }
    if (manualIndex !== undefined) this.active = manualIndex;
  }

  select(index: number) {
    if (this.starts[index] === undefined) return;
    this.advance(this.starts[index], index);
  }

  reset() {
    this.active = -1;
    this.position = 0;
    this.elapsed = 0;
    this.manual = false;
    this.nodes.clear();
    this.edges.clear();
  }
}

function durationText(ms: number) {
  return (ms < 1 ? ms.toFixed(2) : String(Math.round(ms * 10) / 10)) + ' ms';
}

function playerButton(label: string, action: () => void, signal: AbortSignal) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.addEventListener('click', action, { signal });
  return button;
}

export class GraphPlayback<T extends PlaybackStep = PlaybackStep> {
  readonly element = document.createElement('div');
  private readonly events = new AbortController();
  private readonly timeline: PlaybackTimeline<T>;
  private readonly playButton: HTMLButtonElement;
  private readonly previousButton: HTMLButtonElement;
  private readonly nextButton: HTMLButtonElement;
  private readonly resetButton: HTMLButtonElement;
  private readonly progress = document.createElement('span');
  private readonly clock = document.createElement('span');
  private readonly label = document.createElement('span');
  private timer?: number;
  private startedAt?: number;
  private offset = 0;

  constructor(private readonly options: PlaybackOptions<T>) {
    this.timeline = new PlaybackTimeline(options.steps);
    this.element.className = 'nc-graph-player';
    this.element.setAttribute('role', 'group');
    this.element.setAttribute('aria-label', '步骤播放');
    this.element.hidden = !options.steps.length;
    const controls = document.createElement('div');
    controls.className = 'nc-graph-controls';
    const { signal } = this.events;
    this.playButton = playerButton('步骤播放', this.playPause, signal);
    this.playButton.className = 'nc-graph-primary';
    this.previousButton = playerButton('上一步', this.previous, signal);
    this.nextButton = playerButton('下一步', this.next, signal);
    this.resetButton = playerButton('重置', this.reset, signal);
    controls.append(this.playButton, this.previousButton, this.nextButton, this.resetButton);
    const readout = document.createElement('div');
    readout.className = 'nc-graph-readout';
    this.progress.className = this.clock.className = 'nc-graph-progress';
    this.progress.setAttribute('role', 'status');
    this.progress.setAttribute('aria-label', '步骤进度');
    this.clock.setAttribute('aria-label', '回放时间');
    this.label.className = 'nc-graph-step';
    readout.append(this.progress, this.clock, this.label);
    this.element.append(controls, readout);
    this.render(false);
  }

  get activeStep() {
    return this.timeline.frame().activeStep;
  }
  get playing() {
    return this.startedAt !== undefined;
  }

  private render(notify = true) {
    const frame = this.timeline.frame(this.playing);
    const { activeStep, index, elapsedMs, totalMs } = frame;
    const count = this.timeline.steps.length;
    const finished = activeStep && elapsedMs >= totalMs;
    this.playButton.textContent = this.playing ? '暂停' : finished ? '重新播放' : '步骤播放';
    this.previousButton.disabled = index <= 0;
    this.nextButton.disabled = index >= count - 1;
    this.resetButton.disabled = !activeStep;
    this.progress.setAttribute('aria-live', this.playing ? 'off' : 'polite');
    this.progress.textContent = `${index + 1} / ${count}`;
    this.clock.textContent = durationText(elapsedMs) + ' / ' + durationText(totalMs);
    this.label.textContent = this.label.title = activeStep
      ? '#' + activeStep.number + ' ' + activeStep.label
      : '';
    if (notify) this.options.onFrame(frame);
  }

  private stop() {
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    this.timer = undefined;
    this.startedAt = undefined;
  }

  private tick = () => {
    if (this.startedAt === undefined) return;
    const elapsed = this.offset + Math.max(0, performance.now() - this.startedAt);
    if (elapsed >= this.timeline.totalMs) {
      this.reset();
      return;
    }
    this.timeline.advance(elapsed);
    this.render();
    const next = this.timeline.nextMs;
    if (next !== undefined && this.startedAt !== undefined) {
      const remaining = next - this.offset - (performance.now() - this.startedAt);
      this.timer = window.setTimeout(
        this.tick,
        Math.max(0, Math.min(MAX_TIMER_MS, Math.ceil(remaining))),
      );
    }
  };

  playPause = () => {
    if (this.playing) {
      this.pause();
      return;
    }
    if (!this.timeline.steps.length) return;
    const { elapsedMs, totalMs } = this.timeline.frame();
    this.offset = elapsedMs >= totalMs ? 0 : elapsedMs;
    this.startedAt = performance.now();
    this.tick();
  };

  pause = () => {
    if (this.startedAt === undefined) return;
    const elapsed = this.offset + Math.max(0, performance.now() - this.startedAt);
    this.stop();
    if (elapsed >= this.timeline.totalMs) this.timeline.reset();
    else this.timeline.advance(elapsed);
    this.render();
  };

  reset = () => {
    this.stop();
    this.timeline.reset();
    this.render();
  };

  previous = () => this.select(this.timeline.frame().index - 1);
  next = () => this.select(this.timeline.frame().index + 1);

  private select(index: number) {
    const step = this.timeline.steps[index];
    if (!step) return;
    this.stop();
    this.timeline.select(index);
    this.render();
    this.options.onLocate?.(step);
  }

  destroy() {
    this.stop();
    this.events.abort();
  }
}
