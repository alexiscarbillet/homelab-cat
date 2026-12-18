import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createApp } from "../src/app.js";
import { currentPart, currentVisit } from "../src/company.js";
import { parseRokuHost } from "../src/roku.js";
import { parseYoutubeLink } from "../src/youtube.js";

const VIDEO = "abcdefghijk";
const minutes = (n) => n * 60_000;

// A TV that keeps its power, volume and channel, and the commands it got.
function fakeTv({ on = false, volume = 35, app = "home" } = {}) {
  const tv = { on, volume, app, reachable: true, commands: [], launches: 0, plays: false, deafFor: 0, wakes: true };
  tv.fetch = async (input) => {
    const { pathname, searchParams } = new URL(input);
    if (!tv.reachable) throw new TypeError("fetch failed");
    if (pathname === "/query/device-info") return new Response(`<device-info><power-mode>${tv.on ? "PowerOn" : "Ready"}</power-mode></device-info>`);
    if (pathname === "/query/active-app") {
      return new Response(tv.app === "home"
        ? '<active-app><app id="562859" type="home">Roku Dynamic Menu</app></active-app>'
        : `<active-app><app id="${tv.app}">Channel</app></active-app>`);
    }
    if (pathname === "/query/media-player") {
      return new Response(`<player state="${tv.plays ? "play" : "close"}"><plugin id="${tv.app === "home" ? "native-ui" : tv.app}"/></player>`);
    }
    const key = pathname.split("/").pop();
    if (tv.deafFor > 0 && key === "VolumeDown") {
      tv.deafFor -= 1;
      throw new DOMException("timeout", "TimeoutError");
    }
    if (pathname.startsWith("/launch/")) {
      tv.app = key;
      tv.video = searchParams.get("contentID");
      tv.volumeAtLaunch = tv.volume;
      tv.plays = !tv.slow;
      tv.launches += 1;
      tv.commands.push("launch");
    } else {
      if (key === "PowerOn" && tv.ignoresOn > 0) tv.ignoresOn -= 1;
      else if (key === "PowerOn" && tv.wakes) tv.on = true;
      if (key === "PowerOff") tv.on = false;
      if (key === "Home") tv.app = "home";
      if (key === "VolumeDown") tv.volume = Math.max(0, tv.volume - 1);
      if (key === "VolumeUp") tv.volume += 1;
      if (!key.startsWith("Volume")) tv.commands.push(key);
    }
    return new Response("");
  };
  return tv;
}

// A Tuesday, 10:00 local time.
async function setup(tvOptions, { video = true } = {}) {
  const tv = fakeTv(tvOptions);
  const time = { now: new Date(2026, 11, 15, 10, 0) };
  const app = createApp({
    dbPath: ":memory:", env: { ROKU_HOST: "192.168.1.50" }, clock: () => new Date(time.now), fetchImpl: tv.fetch, sleep: async () => {}
  });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  const call = async (method, path, body, user = "alice") => {
    const response = await fetch(`http://127.0.0.1:${app.address().port}${path}`, {
      method,
      headers: {
        ...(user ? { "x-forwarded-tls-client-cert-info": encodeURIComponent(`Subject="OU=member,CN=${user}"`) } : {}),
        ...(body ? { "Content-Type": "application/json" } : {})
      },
      body: body && JSON.stringify(body)
    });
    return { status: response.status, data: await response.json() };
  };
  if (video) await call("POST", "/api/videos", { link: `https://youtu.be/${VIDEO}`, name: "Birds" });
  return {
    tv, app, call, time,
    after: async (n) => { time.now = new Date(time.now.getTime() + minutes(n)); await app.company.tick(); },
    status: () => app.company.status()
  };
}

test("leaving: the TV goes on, quiet before the video opens, with breaks, and off at the end", async (t) => {
  const { tv, app, call, after, status } = await setup();
  t.after(() => app.close());
  assert.equal((await call("POST", "/api/leave", { hours: 3 })).status, 202);
  await app.company.tick();
  assert.deepEqual(tv.commands, ["PowerOn", "launch"]);
  assert.equal(tv.video, VIDEO);
  assert.equal(tv.volumeAtLaunch, 8);
  assert.equal(status().playing.video, "Birds");
  await after(30);
  assert.equal(tv.on, true);
  await after(31); // 1:01, the break
  assert.equal(tv.on, false);
  assert.equal(status().part.playing, false);
  await after(60); // 2:01
  assert.equal(tv.on, true);
  await after(60); // 3:01, over
  assert.equal(tv.on, false);
  assert.equal(status().visit, null);
});

test("back: switches the TV off at once, with the household's own volume set back", async (t) => {
  const { tv, app, call } = await setup();
  t.after(() => app.close());
  await call("PUT", "/api/settings", { volume: 5, normalVolume: 20, playMinutes: 60, restMinutes: 0 });
  await call("POST", "/api/leave", { hours: 1 });
  await app.company.tick();
  assert.equal(tv.volumeAtLaunch, 5);
  await call("POST", "/api/back", {});
  await app.company.tick();
  assert.equal(tv.on, false);
  assert.equal(tv.volume, 20);
});

test("back while the TV is starting: no video opens", async (t) => {
  const { tv, app, call } = await setup();
  t.after(() => app.close());
  const normal = tv.fetch;
  app.company.leave(2);
  app.company.back();
  await app.company.tick();
  assert.equal(normal, tv.fetch);
  assert.ok(!tv.commands.includes("launch"));
  assert.equal(tv.on, false);
  assert.equal((await call("GET", "/api/cat")).data.status.playing, null);
});

test("never takes a TV somebody is using, nor switches it off", async (t) => {
  const { tv, app, call, after, status } = await setup({ on: true, app: "13" });
  t.after(() => app.close());
  await call("POST", "/api/leave", { hours: 2 });
  await app.company.tick();
  assert.deepEqual(tv.commands, []);
  assert.match(status().held, /using the TV/);
  tv.on = false; // even once it is off: somebody is home
  await after(5);
  assert.deepEqual(tv.commands, []);
});

test("lets go when a person switches the TV off or opens something else", async (t) => {
  for (const change of [(tv) => { tv.on = false; }, (tv) => { tv.app = "12"; }]) {
    const { tv, app, call, after, status } = await setup();
    t.after(() => app.close());
    await call("POST", "/api/leave", { hours: 8 });
    await app.company.tick();
    change(tv);
    const { on } = tv;
    for (let i = 0; i < 5; i += 1) await after(1);
    assert.ok(status().held);
    await after(60);
    await after(60);
    assert.deepEqual(tv.commands, ["PowerOn", "launch"]);
    assert.equal(tv.on, on);
  }
});

test("starts from the home screen just after leaving, but not after a break", async (t) => {
  const { tv, app, call, after, status } = await setup({ on: true });
  t.after(() => app.close());
  await call("POST", "/api/leave", { hours: 4 });
  await app.company.tick();
  assert.deepEqual(tv.commands, ["launch"]);
  await after(61);
  assert.equal(tv.on, false);
  tv.on = true; // somebody came home and looks at the menu
  await after(60);
  assert.match(status().held, /using the TV/);
  assert.equal(tv.on, true);
});

test("a schedule starts and stops by itself, only with the TV off, and \"back\" ends it for the day", async (t) => {
  const { tv, app, call, after, status } = await setup();
  t.after(() => app.close());
  assert.equal((await call("POST", "/api/schedules", { days: [2], startTime: "10:30", endTime: "16:00" })).status, 201);
  await app.company.tick();
  assert.equal(tv.on, false);
  await after(31);
  assert.equal(tv.on, true);
  await call("POST", "/api/back", {});
  await app.company.tick();
  assert.equal(tv.on, false);
  await after(120);
  assert.equal(tv.on, false);
  await after(7 * 24 * 60 - 121); // next Tuesday, 10:31
  assert.equal(tv.on, true);
  assert.equal(status().visit.kind, "schedule");
});

test("waits for a TV that is on but does not take keys yet", async (t) => {
  const { tv, app, call } = await setup();
  t.after(() => app.close());
  tv.deafFor = 3;
  await call("POST", "/api/leave", { hours: 1 });
  await app.company.tick();
  assert.deepEqual(tv.commands, ["PowerOn", "launch"]);
  assert.equal(tv.volumeAtLaunch, 8);
});

test("asks again when the TV accepts \"power on\" and does nothing", async (t) => {
  const { tv, app, call } = await setup();
  t.after(() => app.close());
  tv.ignoresOn = 2;
  await call("POST", "/api/leave", { hours: 1 });
  await app.company.tick();
  assert.deepEqual(tv.commands, ["PowerOn", "PowerOn", "PowerOn", "launch"]);
});

test("opens the next video when one ends, not during a short stop", async (t) => {
  const { tv, app, call, after, status } = await setup();
  t.after(() => app.close());
  await call("POST", "/api/videos", { link: "https://youtu.be/ABCDEFGHIJK", name: "Fish" });
  tv.slow = true; // the real one takes about 25 seconds to load a video
  await call("POST", "/api/leave", { hours: 1 });
  await app.company.tick();
  for (let i = 0; i < 4; i += 1) await after(1);
  assert.equal(tv.launches, 1);
  tv.plays = true;
  await after(1);
  tv.plays = false;
  await after(1);
  tv.plays = true;
  await after(1);
  tv.plays = false;
  await after(1);
  assert.equal(tv.launches, 1);
  await after(1);
  assert.equal(tv.launches, 2);
  assert.equal(tv.video, "ABCDEFGHIJK");
  assert.equal(status().playing.video, "Fish");
  assert.equal(tv.volume, 8);
});

test("a TV that does not wake up: gives up and says so", async (t) => {
  const { tv, app, call, after, status } = await setup();
  t.after(() => app.close());
  tv.reachable = false;
  await call("POST", "/api/leave", { hours: 4 });
  await after(1);
  await after(1);
  await after(1);
  assert.match(status().held, /errors/);
  const { events } = (await call("GET", "/api/cat")).data;
  assert.ok(events.some(({ kind, message }) => kind === "error" && /Fast TV start/.test(message)));
});

test("after a restart the app still knows that it switched the TV on", async (t) => {
  const { tv, app, call, time } = await setup();
  t.after(() => app.close());
  await call("POST", "/api/leave", { hours: 1 });
  await app.company.tick();
  const { createCompany } = await import("../src/company.js");
  const { createRoku } = await import("../src/roku.js");
  const restarted = createCompany({
    database: app.database, roku: createRoku("192.168.1.50", { fetchImpl: tv.fetch, sleep: async () => {} }), clock: () => new Date(time.now)
  });
  time.now = new Date(time.now.getTime() + minutes(61));
  await restarted.tick();
  assert.equal(tv.on, false);
});

test("visits and parts", () => {
  const tuesday = (hours, mins = 0) => new Date(2026, 11, 15, hours, mins);
  const rule = { id: "a", days: [2, 3], startTime: "09:00", endTime: "12:00", enabled: true };
  assert.equal(currentVisit(null, [rule], tuesday(8, 59)), null);
  assert.equal(currentVisit(null, [rule], tuesday(9)).kind, "schedule");
  assert.equal(currentVisit(null, [rule], tuesday(12)), null);
  assert.equal(currentVisit(null, [{ ...rule, enabled: false }], tuesday(10)), null);
  assert.equal(currentVisit(null, [{ ...rule, days: [1] }], tuesday(10)), null);
  const visit = { since: tuesday(9), until: tuesday(12) };
  const settings = { playMinutes: 60, restMinutes: 30 };
  assert.deepEqual(currentPart(visit, settings, tuesday(9, 10)), { playing: true, next: tuesday(10) });
  assert.deepEqual(currentPart(visit, settings, tuesday(10, 10)), { playing: false, next: tuesday(10, 30) });
  assert.deepEqual(currentPart(visit, settings, tuesday(11, 40)), { playing: false, next: tuesday(12) });
});

test("YouTube links and the TV's address", () => {
  for (const link of [`https://www.youtube.com/watch?v=${VIDEO}&t=5s`, `https://youtu.be/${VIDEO}?si=x`,
    `https://m.youtube.com/live/${VIDEO}`, `https://youtube.com/embed/${VIDEO}`]) {
    assert.equal(parseYoutubeLink(link), VIDEO, link);
  }
  for (const link of ["", "birds", `https://example.com/watch?v=${VIDEO}`, "https://youtu.be/short",
    "https://www.youtube.com/@channel", `javascript:${VIDEO}`]) {
    assert.equal(parseYoutubeLink(link), null, link);
  }
  assert.equal(parseRokuHost(""), null);
  assert.equal(parseRokuHost("192.168.1.50"), "192.168.1.50");
  for (const host of ["8.8.8.8", "example.com", "192.168.1.50/x"]) assert.throws(() => parseRokuHost(host));
});

test("input checks and sign-in", async (t) => {
  const { app, call } = await setup({}, { video: false });
  t.after(() => app.close());
  assert.equal((await call("GET", "/api/cat", undefined, null)).status, 401);
  assert.equal((await call("POST", "/api/leave", { hours: 2 })).status, 409); // no video
  assert.equal((await call("POST", "/api/leave", { hours: 99 })).status, 400);
  assert.equal((await call("POST", "/api/videos", { link: "https://example.com", name: "x" })).status, 400);
  assert.equal((await call("POST", "/api/videos", { link: `https://youtu.be/${VIDEO}`, name: " " })).status, 400);
  const added = await call("POST", "/api/videos", { link: `https://youtu.be/${VIDEO}`, name: "Birds" });
  assert.equal(added.status, 201);
  assert.equal((await call("POST", "/api/videos", { link: `https://youtu.be/${VIDEO}`, name: "Again" })).status, 409);
  assert.equal((await call("DELETE", `/api/videos/${added.data.videos[0].id}`)).data.videos.length, 0);
  assert.equal((await call("DELETE", "/api/videos/none")).status, 404);
  for (const bad of [{ days: [], startTime: "09:00", endTime: "10:00" }, { days: [8], startTime: "09:00", endTime: "10:00" },
    { days: [1], startTime: "10:00", endTime: "09:00" }, { days: [1], startTime: "9", endTime: "10:00" }]) {
    assert.equal((await call("POST", "/api/schedules", bad)).status, 400);
  }
  const { data } = await call("POST", "/api/schedules", { days: [3, 1], startTime: "09:00", endTime: "10:00" });
  assert.deepEqual(data.schedules[0].days, [1, 3]);
  const path = `/api/schedules/${data.schedules[0].id}`;
  assert.equal((await call("PUT", path, { enabled: false })).data.schedules[0].enabled, false);
  assert.equal((await call("DELETE", path)).data.schedules.length, 0);
  assert.equal((await call("PUT", "/api/settings", { volume: 80, normalVolume: null, playMinutes: 60, restMinutes: 60 })).status, 400);
  // The TV volume to set back is required: without it the TV would stay at the cat's volume.
  assert.equal((await call("PUT", "/api/settings", { volume: 8, normalVolume: null, playMinutes: 60, restMinutes: 60 })).status, 400);
  assert.equal((await call("PUT", "/api/settings", { volume: 8, playMinutes: 60, restMinutes: 60 })).status, 400);
  assert.equal((await fetch(`http://127.0.0.1:${app.address().port}/metrics`).then((r) => r.text())).includes("homelab_cat_playing 0"), true);
});
