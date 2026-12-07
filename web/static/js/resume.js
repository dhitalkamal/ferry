// Decides when running transfers must stop. A reconnect repeats the hello
// and reloads the key, which must not cancel anything.
export function sameRid(prev, next) {
    return prev !== "" && prev === next;
}
// raw is the exported key. A missing key is never "the same": work that
// needs the key stops when it goes.
export function sameRoomState(prevRid, prevRaw, rid, raw) {
    return sameRid(prevRid, rid) && prevRaw !== null && raw !== null && prevRaw === raw;
}
// Asks probe until it answers or ms have passed, one try every stepMs.
export async function pollFor(probe, ms, stepMs, sleep = (d) => new Promise((r) => setTimeout(r, d))) {
    for (let waited = 0;; waited += stepMs) {
        const got = probe();
        if (got !== null)
            return got;
        if (waited >= ms)
            return null;
        await sleep(stepMs);
    }
}
// Waits for the download worker to start. It ends early when the transfer
// itself ends (a cancel or a failure), so a cancel never waits for the timeout.
export async function raceStart(started, done, ms) {
    let timer;
    const timeout = new Promise((r) => {
        timer = setTimeout(() => r("timeout"), ms);
    });
    try {
        return await Promise.race([
            started.then(() => "started"),
            timeout,
            done.then(() => "done", () => "done"),
        ]);
    }
    finally {
        clearTimeout(timer);
    }
}
