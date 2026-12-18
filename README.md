# homelab-cat

Cat company: switches on a Roku TV at a low volume and plays a video for the cat while nobody is
home, on demand or every week, then switches the TV off again.

## Features

- "I'm leaving", for a number of hours, and "I'm back". Or weekly times, which start by themselves.
- It plays for some minutes, then the TV is off for some minutes, and again (60 and 60 at first; a
  break of 0 plays without stopping).
- YouTube videos, one after the other: the next one opens when one ends, and at each start. With
  autoplay on in the TV's YouTube app, YouTube opens its own choice first: turn it off.
- The volume is set on the home screen, before the video opens. A Roku TV reports no volume and only
  takes steps, so the app goes down to silence, then up. "Your own volume" is set back the same way
  before the TV goes off.
- It stays out of people's way: it starts only if the TV is off (just after "I'm leaving", also from
  the home screen). Once somebody switches the TV off or opens another channel, the app leaves the
  TV alone until the next time, and does not switch it off.
- Everybody with a personal lab certificate can do everything. SQLite with write-ahead logging.

What it cannot see: somebody watching YouTube on the same TV during a session looks like the cat's
video. Press "I'm back" first. YouTube's ads are also beyond its control: they can be louder than
the video.

## The TV

- *Settings > System > Power > Fast TV start* on: otherwise the TV leaves the network when it is off
  and cannot be switched on.
- *Settings > System > Advanced system settings > Control by mobile apps* on.
- A fixed address on the router, for `ROKU_HOST`.
- Check the TV's own power saving: it may switch it off after some hours without the remote.

The TV's control protocol (ECP, port 8060) has no password: the app only accepts a private address,
and in the cluster a network policy lets it reach that address only.

## Run locally

Requires Node.js 24 or newer. No package install is needed.

```sh
DEV_IDENTITY=member:alice ROKU_HOST=192.168.1.50 npm start
```

Open [http://localhost:8080](http://localhost:8080). Without `ROKU_HOST` the page works, and starting
says that no TV answers. `TZ` is the time zone of the weekly times (for example
`TZ=Europe/Paris`). The default database is `./data/cat.sqlite`; set `PORT`, `HOST` or `DB_PATH` to
change the port, address or database file. With `METRICS_PORT` set, `/metrics` is served only on that
port.

In the homelab, Traefik checks the household client certificate and passes its name (CN) and role
(OU) to the app; `src/identity.js` (the same file in every homelab app) reads them only when
`IDENTITY_REQUIRED=true`.

Run the tests with `npm test`: they use a simulated TV.

## How it works

`src/company.js` looks every 30 seconds at what should be happening and at the TV, and acts on the
difference, one action at a time. What it needs to remember (away until when, whether it switched
the TV on, which session to leave alone) is in the database, so a restart does not forget a TV that
is on. Run one copy only.

## API

- `GET /api/cat`: everything on the page: status, settings, videos, schedules, last events. Every
  other call answers the same.
- `POST /api/leave` (`{ "hours": 8 }`, 1 to 14) and `POST /api/back` (`{}`).
- `PUT /api/settings` (`{ volume, normalVolume, playMinutes, restMinutes }`). `normalVolume` is
  required: the TV reports no volume, so it is the level set back before the TV goes off
  ("I'm back", a break, the end of a visit). The page warns while it is not set.
- `POST /api/videos` (`{ link, name }`) and `DELETE /api/videos/:id`.
- `POST /api/schedules` (`{ days: [1, 2], startTime: "09:00", endTime: "17:00" }`, 1 is Monday),
  `PUT /api/schedules/:id` (`{ enabled }`) and `DELETE /api/schedules/:id`.

## Operations

- `GET /healthz` checks the database. `/metrics`: `homelab_cat_visit_active`, `homelab_cat_playing`,
  `homelab_cat_videos`, `homelab_cat_db_up`, database and WAL size, health query duration, and
  `homelab_authz_denied_total` (alert AppAuthorizationDenied).
- The container runs as UID/GID `1000:1000`, listens on port `8080` and keeps the database in
  `/data`; mount persistent storage there. Only Traefik may reach the app port: the identity
  header is trusted because of that network policy (`homelab-app` chart, `identity.enabled`).
- Logs are JSON.

## Tracing

The image starts with `node --import ./tracing.mjs server.js`. `tracing.mjs` (the same file in
every homelab app) loads OpenTelemetry only when `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is set, as
the `homelab-app` chart does, and sends the spans to VictoriaTraces. Without it, it does nothing.
The OpenTelemetry packages are the only runtime dependencies; CI scans them and the image with
Trivy.
