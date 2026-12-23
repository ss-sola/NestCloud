// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';

type Step = {
  number: number;
  visualId: string;
  edgeId: string;
  label: string;
  startMs: number;
  durationMs: number;
  outcome: string;
};
type Frame = {
  playing: boolean;
  elapsedMs: number;
  totalMs: number;
  activeStep?: Step;
  nodeStates: ReadonlyMap<string, string>;
  edgeStates: ReadonlyMap<string, string>;
};

function call(number: number, offset: number, length: number, failed = false): Step {
  return {
    number,
    visualId: 'file',
    edgeId: 'rpc',
    label: 'FileService.load',
    startMs: 1797300000000 + offset,
    durationMs: length,
    outcome: failed ? 'failed' : 'succeeded',
  };
}

async function setup(steps: Step[]) {
  const { GraphPlayback } = await vi.importActual<{
    GraphPlayback: new (options: {
      steps: Step[];
      onFrame: (frame: Frame) => void;
      onLocate: (step: Step) => void;
    }) => {
      element: HTMLDivElement;
      destroy(): void;
    };
  }>('../../../console/shared/graph/playback.ts');
  const locate = vi.fn();
  const render = vi.fn<(frame: Frame) => void>();
  const player = new GraphPlayback({ steps, onFrame: render, onLocate: locate });
  document.body.append(player.element);
  function click(name: string) {
    const button = [...player.element.querySelectorAll('button')].find(
      (node) => node.textContent === name,
    );
    if (!button) throw Error('缺少播放控件 ' + name);
    button.click();
  }
  const progress = () => player.element.querySelector('[role="status"]')?.textContent;
  const frame = () => render.mock.lastCall![0];
  return { player, locate, render, frame, progress, click };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

it('按开始和结束边界播放，共用的节点与边等待所有重叠调用完成', async () => {
  vi.useFakeTimers();
  const steps = [
    call(3, 0, 140),
    call(6, 40, 12, true),
    { ...call(9, 71, 3), visualId: 'second', edgeId: 'second-edge' },
  ];
  const { player, progress, frame, click } = await setup(steps);
  expect(progress()).toBe('0 / 3');
  click('步骤播放');
  expect(frame().activeStep).toBe(steps[0]);
  vi.advanceTimersByTime(40);
  expect(frame().activeStep).toBe(steps[1]);
  expect(progress()).toBe('2 / 3');
  vi.advanceTimersByTime(12);
  expect(frame().nodeStates.get('file')).toBe('running');
  expect(frame().edgeStates.get('rpc')).toBe('running');
  vi.advanceTimersByTime(19);
  expect(frame().nodeStates.get('second')).toBe('running');
  vi.advanceTimersByTime(3);
  expect(frame().nodeStates.get('second')).toBe('succeeded');
  vi.advanceTimersByTime(66);
  expect(progress()).toBe('0 / 3');
  expect(frame().nodeStates.size).toBe(0);
  expect(frame().playing).toBe(false);
  player.destroy();
});

it('中途暂停后从精确毫秒继续，手动跳转定位并可重置', async () => {
  vi.useFakeTimers();
  const steps = [call(3, 0, 140), call(6, 40, 12), call(9, 71, 16)];
  const { player, locate, progress, frame, click } = await setup(steps);
  click('步骤播放');
  vi.advanceTimersByTime(19);
  click('暂停');
  expect(frame().elapsedMs).toBe(19);
  vi.advanceTimersByTime(100);
  expect(progress()).toBe('1 / 3');
  click('步骤播放');
  vi.advanceTimersByTime(20);
  expect(progress()).toBe('1 / 3');
  vi.advanceTimersByTime(1);
  expect(progress()).toBe('2 / 3');
  expect(locate).not.toHaveBeenCalled();
  click('上一步');
  expect(locate).toHaveBeenLastCalledWith(steps[0]);
  click('下一步');
  expect(locate).toHaveBeenLastCalledWith(steps[1]);
  click('重置');
  expect(progress()).toBe('0 / 3');
  expect(vi.getTimerCount()).toBe(0);
  player.destroy();
});

it('同一毫秒的零时长调用按次查看，保留每次结果和原始序号', async () => {
  vi.useFakeTimers();
  const { player, frame, click, progress } = await setup([call(4, 0, 0), call(8, 0, 0, true)]);
  click('下一步');
  expect(player.element.textContent).toContain('#4 FileService.load');
  expect(frame().nodeStates.get('file')).toBe('succeeded');
  click('下一步');
  expect(frame().nodeStates.get('file')).toBe('failed');
  expect(frame().activeStep?.number).toBe(8);
  click('重新播放');
  expect(progress()).toBe('0 / 2');
  player.destroy();
});

it('卸载组件时清除时钟与按钮订阅', async () => {
  vi.useFakeTimers();
  const { player, render, click } = await setup([call(1, 0, 200), call(2, 20, 30)]);
  click('步骤播放');
  player.destroy();
  const count = render.mock.calls.length;
  vi.advanceTimersByTime(100);
  click('下一步');
  expect(render).toHaveBeenCalledTimes(count);
  expect(vi.getTimerCount()).toBe(0);
});
