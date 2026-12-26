// WebSocket I/O is real even when the tests advance the application's timers.
// Read the frames in order, including any that arrived before wait(). The test runner bounds a missing frame.
export function socketInbox<T>() {
  const frames: T[] = [];
  let cursor = 0;
  let next = Promise.withResolvers<void>();
  return {
    frames,
    push(frame: T) {
      frames.push(frame);
      next.resolve();
      next = Promise.withResolvers<void>();
    },
    async wait(matches: (frame: T) => boolean): Promise<T> {
      for (;;) {
        if (cursor === frames.length) await next.promise;
        const frame = frames[cursor++]!;
        if (matches(frame)) return frame;
      }
    },
  };
}
