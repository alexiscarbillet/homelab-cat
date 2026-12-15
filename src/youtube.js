const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

// The video ID of a YouTube link (watch, youtu.be, live, shorts, embed), or null.
export function parseYoutubeLink(value) {
  let url;
  try {
    url = new URL(String(value ?? "").trim());
  } catch {
    return null;
  }
  if (!["https:", "http:"].includes(url.protocol)) return null;
  const host = url.hostname.replace(/^(www|m|music)\./, "");
  let id = null;
  if (host === "youtu.be") id = url.pathname.slice(1).split("/")[0];
  else if (host === "youtube.com") {
    id = url.pathname === "/watch" ? url.searchParams.get("v") : /^\/(?:live|shorts|embed)\/([^/]+)/.exec(url.pathname)?.[1];
  }
  return id && VIDEO_ID.test(id) ? id : null;
}
