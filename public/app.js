const $ = (id) => document.getElementById(id);
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
let timeZone;

function make(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.textContent = text;
  return node;
}

async function request(path, method = "GET", body) {
  const response = await fetch(path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  const data = response.headers.get("content-type")?.includes("application/json") ? await response.json() : null;
  if (!response.ok) throw new Error(data?.error ?? `Request failed (${response.status}).`);
  return data;
}

function showError(node, message = "") {
  node.textContent = message;
  node.hidden = !message;
}

// The times of the TV's home, also when the page is opened from elsewhere.
const clockTime = (iso) => new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", timeZone }).format(new Date(iso));
const dayTime = (iso) => new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit", timeZone }).format(new Date(iso));

function describe({ visit, held, part, playing, working }) {
  if (working === "starting") return ["Switching the TV on…", "The volume is set first. This takes about half a minute."];
  if (working === "stopping") return ["Switching the TV off…", ""];
  if (held && !playing) return ["Leaving the TV alone", `${held} Until ${clockTime(visit.until)}.`];
  if (playing) return [`Playing "${playing.video}"`, part ? `Until ${clockTime(part.next)}.` : "About to stop."];
  if (part?.playing) return ["About to start…", ""];
  if (part) return ["Quiet break", part.next === visit.until ? `Nothing more until ${clockTime(visit.until)}.` : `Plays again at ${clockTime(part.next)}.`];
  return ["Nothing is playing for the cat", "Press \"I'm leaving\" when you go out, or add a weekly time below."];
}

const tvState = (tv) => !tv?.reachable ? "The TV does not answer" : tv.on ? "The TV is on" : "The TV is off and ready";

function row(content, label, onRemove) {
  const item = make("li");
  const remove = make("button", "remove", "Remove");
  remove.type = "button";
  remove.setAttribute("aria-label", `Remove ${label}`);
  remove.addEventListener("click", onRemove);
  item.append(content, remove);
  return item;
}

function render(data, { settings = false } = {}) {
  ({ timeZone } = data);
  const { status, videos, schedules, events } = data;
  const [title, detail] = describe(status);
  // Only when changed: it is announced to screen readers.
  if ($("now-title").textContent !== title) $("now-title").textContent = title;
  $("now-detail").textContent = detail;
  $("tv-state").textContent = tvState(status.tv);
  $("leave").disabled = videos.length === 0 || (status.visit?.kind === "away" && !status.held);
  $("back").disabled = !status.visit && !status.playing;
  $("time-zone").textContent = `Times: ${timeZone}.`;

  $("videos").replaceChildren(...videos.map((video) => {
    const link = make("a", "", video.name);
    link.href = `https://www.youtube.com/watch?v=${encodeURIComponent(video.youtubeId)}`;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return row(link, video.name, () => act(() => request(`/api/videos/${video.id}`, "DELETE")));
  }));
  if (!videos.length) $("videos").append(make("li", "", "No video yet: add one below."));

  $("schedules").replaceChildren(...schedules.map((schedule) => {
    const text = `${schedule.days.map((day) => DAYS[day - 1]).join(", ")}, ${schedule.startTime} to ${schedule.endTime}`;
    const label = make("label");
    const box = make("input");
    box.type = "checkbox";
    box.checked = schedule.enabled;
    box.addEventListener("change", () => act(() => request(`/api/schedules/${schedule.id}`, "PUT", { enabled: box.checked })));
    label.append(box, text);
    return row(label, text, () => act(() => request(`/api/schedules/${schedule.id}`, "DELETE")));
  }));

  $("events").replaceChildren(...events.map(({ at, kind, message }) => {
    const item = make("li", kind === "error" ? "event-error" : "");
    const time = make("time", "", dayTime(at));
    time.dateTime = at;
    item.append(time, make("span", "", message));
    return item;
  }));
  if (!events.length) $("events").append(make("li", "events-none", "Nothing yet."));

  $("volume-warning").hidden = data.settings.normalVolume !== null;
  if (settings) {
    $("volume").value = data.settings.volume;
    $("normal-volume").value = data.settings.normalVolume ?? "";
    $("play-minutes").value = data.settings.playMinutes;
    $("rest-minutes").value = data.settings.restMinutes;
  }
}

async function act(action, errorNode = $("page-error")) {
  showError(errorNode);
  try {
    render(await action());
    return true;
  } catch (error) {
    showError(errorNode, error.message);
    return false;
  }
}

function onSubmit(id, send, after = () => {}) {
  const form = $(id);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (await act(send, form.querySelector(".error"))) after(form);
  });
}

for (const hours of [1, 2, 3, 4, 6, 8, 10, 12]) {
  const option = make("option", "", hours === 1 ? "1 hour" : `${hours} hours`);
  option.value = hours;
  option.selected = hours === 8;
  $("hours").append(option);
}
DAYS.forEach((day, index) => {
  const label = make("label");
  const box = make("input");
  box.type = "checkbox";
  box.value = index + 1;
  box.checked = index < 5;
  label.append(box, day);
  $("days").append(label);
});

$("leave").addEventListener("click", () => act(() => request("/api/leave", "POST", { hours: Number($("hours").value) })));
$("back").addEventListener("click", () => act(() => request("/api/back", "POST", {})));
onSubmit("video-form", () => request("/api/videos", "POST", { link: $("video-link").value, name: $("video-name").value }), (form) => form.reset());
onSubmit("schedule-form", () => request("/api/schedules", "POST", {
  days: [...$("days").querySelectorAll("input:checked")].map(({ value }) => Number(value)),
  startTime: $("start").value,
  endTime: $("end").value
}));
onSubmit("settings-form", () => request("/api/settings", "PUT", {
  volume: Number($("volume").value),
  normalVolume: $("normal-volume").value === "" ? null : Number($("normal-volume").value),
  playMinutes: Number($("play-minutes").value),
  restMinutes: Number($("rest-minutes").value)
}));

async function refresh(first) {
  try {
    render(await request("/api/cat"), { settings: first });
    showError($("page-error"));
    return true;
  } catch (error) {
    showError($("page-error"), error.message);
    return false;
  }
}

let loaded = await refresh(true);
setInterval(async () => {
  if (!document.hidden) loaded = await refresh(!loaded) || loaded;
}, 5000);
