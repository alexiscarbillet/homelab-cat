// The TV: a Roku TV, through its local control protocol (ECP, HTTP on port 8060).
import { isIP } from "node:net";

const ECP_PORT = 8060;
const REQUEST_TIMEOUT_MS = 4000;
export const YOUTUBE_CHANNEL_ID = "837";
// The TV reports no volume and takes no level, only one step up or down, from 0 to 100. A few more
// than 100 steps down always end at 0, wherever it was.
const STEPS_TO_SILENCE = 105;
const KEY_PAUSE_MS = 80;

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
    } catch {
      throw new RokuError("The TV does not answer.");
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
    powerOff: () => press("PowerOff"),
    home: () => press("Home"),
    async silence() {
      await pressMany("VolumeDown", STEPS_TO_SILENCE);
    },
    raiseVolume: (steps) => pressMany("VolumeUp", steps),
    playYoutube: (videoId) => send("POST", `/launch/${YOUTUBE_CHANNEL_ID}?${new URLSearchParams({ contentID: videoId })}`)
  };
}
