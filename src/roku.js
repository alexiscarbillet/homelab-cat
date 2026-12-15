// The TV: a Roku TV, through its local control protocol (ECP, HTTP on port 8060).
import { isIP } from "node:net";

const ECP_PORT = 8060;
const REQUEST_TIMEOUT_MS = 4000;
export const YOUTUBE_CHANNEL_ID = "837";
// The TV reports no volume and takes no level, only one step up or down, from 0 to 100. A few more
// than 100 steps down always end at 0, wherever it was.
const STEPS_TO_SILENCE = 105;
const KEY_PAUSE_MS = 80;
// Just switched on, the TV says "PowerOn" but leaves the first keys without an answer (2026-12-15).
const READY_CHECKS = 8;
const READY_PAUSE_MS = 2000;
// Switched on again right after "PowerOff", it hangs for more than a minute (2026-12-15).
const OFF_PAUSE_MS = 10_000;

export class RokuError extends Error {}

export function parseRokuHost(value = "") {
  const host = value.trim();
  if (!host) return null;
  const [first, second] = isIP(host) === 4 ? host.split(".").map(Number) : [];
  const isPrivate = first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
  if (!isPrivate) throw new Error("ROKU_HOST must be a private IPv4 address.");
  return host;
}

export function createRoku(host, { fetchImpl = fetch, sleep = (ms) => new Promise((done) => setTimeout(done, ms)) } = {}) {
  async function send(method, path) {
    if (!host) throw new RokuError("No TV is set up: ROKU_HOST is empty.");
    let response;
    try {
      response = await fetchImpl(`http://${host}:${ECP_PORT}${path}`, {
        method, redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
    } catch (error) {
      const reason = error?.name === "TimeoutError" ? "no answer in time" : "not reachable";
      throw new RokuError(`The TV did not take "${path.split("?")[0].split("/").pop()}": ${reason}.`);
    }
    if (!response.ok) throw new RokuError(`The TV refused a command (HTTP ${response.status}).`);
    return response.text();
  }

  const press = (key) => send("POST", `/keypress/${key}`);

  async function pressMany(key, times) {
    for (let i = 0; i < times; i += 1) {
      await press(key);
      await sleep(KEY_PAUSE_MS);
    }
  }

  return {
    // { reachable, on, app: { id, home } }. Off with "Fast TV start", the TV still answers.
    async state() {
      let info;
      try {
        info = await send("GET", "/query/device-info");
      } catch {
        return { reachable: false, on: false, app: null };
      }
      if (!/<power-mode>\s*PowerOn\s*<\/power-mode>/i.test(info)) return { reachable: true, on: false, app: null };
      let xml = "";
      try {
        xml = await send("GET", "/query/active-app");
      } catch { /* starting: no app known yet */ }
      const [, attributes] = /<app\b([^>]*)>/i.exec(xml) ?? [];
      const id = /\bid="([^"]*)"/i.exec(attributes ?? "")?.[1] ?? null;
      // The home screen has no id on some models, type="home" on others; a screensaver runs over it.
      const home = Boolean(xml) && (id === null || /\btype="home"/i.test(attributes ?? ""));
      return { reachable: true, on: true, app: xml ? { id, home } : null };
    },
    powerOn: () => press("PowerOn"),
    async powerOff() {
      await press("PowerOff");
      await sleep(OFF_PAUSE_MS);
    },
    home: () => press("Home"),
    // Down to 0, once the TV takes keys.
    async silence() {
      for (let i = 1; ; i += 1) {
        await sleep(READY_PAUSE_MS);
        try {
          await press("VolumeDown");
          break;
        } catch (error) {
          if (i >= READY_CHECKS) throw error;
        }
      }
      await pressMany("VolumeDown", STEPS_TO_SILENCE);
    },
    raiseVolume: (steps) => pressMany("VolumeUp", steps),
    // Whether YouTube plays (or is paused or loading) something; null when the TV does not say.
    async youtubePlays() {
      let xml;
      try {
        xml = await send("GET", "/query/media-player");
      } catch {
        return null;
      }
      const state = /<player\b[^>]*\bstate="([^"]*)"/i.exec(xml)?.[1];
      const plugin = /<plugin\b[^>]*\bid="([^"]*)"/i.exec(xml)?.[1];
      return state === undefined ? null : plugin === YOUTUBE_CHANNEL_ID && !["close", "stop", "none"].includes(state);
    },
    playYoutube: (videoId) => send("POST", `/launch/${YOUTUBE_CHANNEL_ID}?${new URLSearchParams({ contentID: videoId })}`)
  };
}
