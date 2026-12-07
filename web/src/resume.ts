// Decides when running transfers must stop. A reconnect repeats the hello
// and reloads the key, which must not cancel anything.

export function sameRid(prev: string, next: string): boolean {
  return prev !== "" && prev === next;
}

// raw is the exported key. A missing key is never "the same": work that
// needs the key stops when it goes.
export function sameRoomState(prevRid: string, prevRaw: string | null, rid: string, raw: string | null): boolean {
  return sameRid(prevRid, rid) && prevRaw !== null && raw !== null && prevRaw === raw;
}

// Asks probe until it answers or ms have passed, one try every stepMs.
export async function pollFor<T>(
  probe: () => T | null,
  ms: number,
  stepMs: number,
  sleep: (ms: number) => Promise<void> = (d) => new Promise((r) => setTimeout(r, d)),
): Promise<T | null> {
  for (let waited = 0; ; waited += stepMs) {
    const got = probe();
    if (got !== null) return got;
    if (waited >= ms) return null;
    await sleep(stepMs);
  }
}

// Waits for the download worker to start. It ends early when the transfer
// itself ends (a cancel or a failure), so a cancel never waits for the timeout.
export async function raceStart(
  started: Promise<void>,
  done: Promise<unknown>,
  ms: number,
): Promise<"started" | "timeout" | "done"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((r) => {
    timer = setTimeout(() => r("timeout"), ms);
  });
  try {
    return await Promise.race([
      started.then(() => "started" as const),
      timeout,
      done.then(
        () => "done" as const,
        () => "done" as const,
      ),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
