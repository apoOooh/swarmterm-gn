// Chromium slows the timers of a hidden page to one wake-up per minute, but
// not those of its workers. See clock.ts.
self.onmessage = ({ data: [id, ms] }: MessageEvent<[number, number]>) => {
  setTimeout(() => self.postMessage(id), ms)
}
export {}
