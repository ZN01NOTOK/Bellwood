import { openSync, writeSync } from "node:fs";

const prefix = process.env.BW_TICK;
delete process.env.BW_TICK;
let fd;
if (prefix) {
  try {
    fd = openSync(prefix + ".daemon", "a");
    tick("node", 0);
    tick("evaluation");
  } catch {}
}
let statusSeen = false;
export function tick(phase, time = performance.now()) {
  if (fd === undefined) return;
  if (phase === "status") {
    if (statusSeen) return;
    statusSeen = true;
  }
  try {
    writeSync(fd, Math.round(performance.timeOrigin + time) + " " + phase + "\n");
  } catch {}
}
