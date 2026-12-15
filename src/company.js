// When the TV plays for the cat, and the rules that keep it out of people's way:
//
// - A "visit" is why it may play: "I'm leaving" (until a set time) or a schedule of the week.
// - During a visit it plays for some minutes, then the TV is off for some minutes, and again.
// - It starts only when the TV is off; just after "I'm leaving", also from the home screen.
// - Once a person uses the TV (switched it on or off, opened something else), the app lets go of it
//   for the rest of the visit and does not switch it off.
// - When a video ends, the next one of the list opens.
// - The volume is set before the video opens: it can never start loud.
import { addEvent, listSchedules, listVideos, readSettings, readState, writeState } from "./database.js";
import { YOUTUBE_CHANNEL_ID } from "./roku.js";

const TICK_MS = 30_000;
const START_CHECKS = 20; // times 2 s: the TV wakes up
const CHECK_MS = 2000;
const ASK_AGAIN = 5; // checks between two "PowerOn": the TV may accept one and do nothing
const MAX_MISSES = 3; // checks in a row before "somebody else" or "gone" is believed
const MAX_FAILURES = 3;
const ENDED_CHECKS = 2; // checks in a row without a picture: the video ended, not a short pause
const MINUTE = 60_000;
const LEAVING_MS = 5 * MINUTE;

const atTime = (now, time) => {
  const [hours, minutes] = time.split(":").map(Number);
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), hours, minutes);
};

// The visit at this moment, or null. "I'm leaving" goes before the schedules.
export function currentVisit(away, schedules, now) {
  if (away && new Date(away.until) > now) {
    return { key: `away ${away.since}`, kind: "away", since: new Date(away.since), until: new Date(away.until) };
  }
  const weekday = now.getDay() || 7;
  for (const { id, days, startTime, endTime, enabled } of schedules) {
    const since = atTime(now, startTime);
    const until = atTime(now, endTime);
    if (enabled && days.includes(weekday) && since <= now && now < until) {
      return { key: `schedule ${id} ${since.toISOString()}`, kind: "schedule", since, until };
    }
  }
  return null;
}

// Within a visit: { playing, next }, next being when that changes.
export function currentPart({ since, until }, { playMinutes, restMinutes }, now) {
  if (restMinutes === 0) return { playing: true, next: until };
  const cycle = (playMinutes + restMinutes) * MINUTE;
  const into = (now - since) % cycle;
  const playing = into < playMinutes * MINUTE;
  const next = new Date(now.getTime() - into + (playing ? playMinutes * MINUTE : cycle));
  return { playing, next: next < until ? next : until };
}

export function createCompany({ database, roku, clock = () => new Date(), sleep = (ms) => new Promise((done) => setTimeout(done, ms)) }) {
  let queue = Promise.resolve();
  let timer = null;
  let misses = 0;
  let failures = 0;
  let seen = false; // the video was seen playing since it was opened
  let stopped = 0;
  let working = null; // "starting" or "stopping", for the page
  let tv = null;

  const visit = () => currentVisit(readState(database, "away"), listSchedules(database), clock());
  const log = (kind, message) => {
    addEvent(database, clock(), kind, message);
    console.log(JSON.stringify({ level: kind === "error" ? "warn" : "info", event: "company", kind, message }));
  };

  // The visit to play for now, or null: none, a break, or a person has the TV.
  function wanted() {
    const now = visit();
    if (!now || readState(database, "held")?.key === now.key) return null;
    return currentPart(now, readSettings(database), clock()).playing ? now : null;
  }

  // Leaves the TV alone until this visit is over.
  function hold(key, reason) {
    writeState(database, "held", { key, reason });
    log("held", reason);
  }

  async function switchOff() {
    const { normalVolume } = readSettings(database);
    await roku.home();
    if (normalVolume !== null) {
      await roku.silence();
      await roku.raiseVolume(normalVolume);
    }
    await roku.powerOff();
  }

  // The one not played for the longest time.
  const nextVideo = () => listVideos(database).sort((a, b) => (a.lastPlayedAt ?? "").localeCompare(b.lastPlayedAt ?? ""))[0];

  async function open(video) {
    await roku.playYoutube(video.youtubeId);
    database.prepare("UPDATE videos SET last_played_at = ? WHERE id = ?").run(clock().toISOString(), video.id);
    seen = false;
    stopped = 0;
    log("started", `Playing "${video.name}".`);
  }

  async function start(now) {
    tv = await roku.state();
    if (!tv.reachable) throw new Error("The TV does not answer: is \"Fast TV start\" on, and the TV plugged in?");
    const justLeft = now.kind === "away" && clock() - now.since < LEAVING_MS;
    if (tv.on && !(justLeft && tv.app?.home)) {
      return hold(now.key, "Somebody is using the TV, so it was left alone.");
    }
    const video = nextVideo();
    if (!video) return hold(now.key, "There is no video to play: add one first.");

    working = "starting";
    // Saved first: whatever happens next, the app knows that it switched this TV on.
    writeState(database, "playing", { key: now.key, video: video.name, since: clock().toISOString() });
    const stillWanted = () => wanted()?.key === now.key;
    if (!tv.on) await roku.powerOn();
    for (let i = 0; ; i += 1) {
      tv = await roku.state();
      if (tv.on && tv.app) break;
      if (i >= START_CHECKS) throw new Error("The TV did not switch on.");
      await sleep(CHECK_MS);
      if (!tv.on && i % ASK_AGAIN === ASK_AGAIN - 1) await roku.powerOn().catch(() => {});
    }
    if (stillWanted()) await roku.silence();
    if (stillWanted()) await roku.raiseVolume(readSettings(database).volume);
    if (!stillWanted()) return stop("Stopped while starting.");
    await open(video);
    misses = 0;
    failures = 0;
  }

  async function stop(message) {
    working = "stopping";
    await switchOff();
    writeState(database, "playing", null);
    failures = 0;
    log("stopped", message);
  }

  async function follow(playing) {
    tv = await roku.state();
    const letGo = (reason) => {
      misses = 0;
      writeState(database, "playing", null);
      if (visit()?.key === playing.key) hold(playing.key, reason);
      else log("held", reason);
    };
    if (tv.reachable && !tv.on) return letGo("The TV was switched off by hand.");
    if (!tv.reachable || tv.app?.id !== YOUTUBE_CHANNEL_ID) {
      misses += 1;
      if (misses < MAX_MISSES) return;
      return letGo(tv.reachable ? "Somebody opened something else on the TV, so it was left alone." : "The TV stopped answering.");
    }
    misses = 0;
    if (wanted()?.key !== playing.key) {
      const onBreak = visit()?.key === playing.key && readState(database, "held")?.key !== playing.key;
      return stop(onBreak ? "Break: the TV is off." : "Finished: the TV is off.");
    }
    const plays = await roku.youtubePlays();
    if (plays) {
      seen = true;
      stopped = 0;
    } else if (plays === false && seen) {
      stopped += 1;
      const video = nextVideo();
      if (stopped < ENDED_CHECKS || !video) return;
      await open(video);
      writeState(database, "playing", { ...playing, video: video.name });
    }
  }

  async function step() {
    const away = readState(database, "away");
    if (away && new Date(away.until) <= clock()) writeState(database, "away", null);
    const playing = readState(database, "playing");
    const now = wanted();
    try {
      if (playing) await follow(playing);
      else if (now) await start(now);
    } catch (error) {
      failures += 1;
      log("error", error.message);
      // A start that failed half-way: do not leave the TV on for nothing.
      if (!playing && readState(database, "playing")) {
        await switchOff().catch(() => {});
        writeState(database, "playing", null);
      }
      if (failures >= MAX_FAILURES) {
        failures = 0;
        if (playing) writeState(database, "playing", null);
        const key = playing?.key ?? now?.key;
        if (key && visit()?.key === key) hold(key, "Too many errors: it will not try again this time.");
      }
    } finally {
      working = null;
    }
  }

  // One at a time: a start or a stop is many commands.
  function tick() {
    queue = queue.then(step).catch((error) => {
      console.error(JSON.stringify({ level: "error", event: "company_failed", message: error.message }));
    });
    return queue;
  }

  return {
    tick,
    run() {
      timer = setInterval(tick, TICK_MS);
      timer.unref();
      return tick();
    },
    close: () => clearInterval(timer),
    // Not awaited by the page: switching on and setting the volume takes about half a minute.
    leave(hours) {
      const now = clock();
      failures = 0;
      writeState(database, "held", null);
      writeState(database, "away", { since: now.toISOString(), until: new Date(now.getTime() + hours * 60 * MINUTE).toISOString() });
      log("away", `"I'm leaving", for ${hours} hour${hours === 1 ? "" : "s"}.`);
      return tick();
    },
    // Also ends the schedule of this moment: somebody is home.
    back() {
      writeState(database, "away", null);
      log("back", "\"I'm back\".");
      const now = visit();
      if (now) hold(now.key, "Somebody is home.");
      return tick();
    },
    status() {
      const now = visit();
      const held = readState(database, "held");
      const isHeld = Boolean(now && held?.key === now.key);
      const part = now && !isHeld ? currentPart(now, readSettings(database), clock()) : null;
      return {
        visit: now && { kind: now.kind, until: now.until.toISOString() },
        held: isHeld ? held.reason : null,
        part: part && { playing: part.playing, next: part.next.toISOString() },
        playing: readState(database, "playing"),
        working,
        tv
      };
    },
    async look() {
      if (!working) tv = await roku.state();
      return tv;
    }
  };
}
