# HOME ENERGY & BATTERY

HOME ENERGY & BATTERY is a local LAN tool for discovering, monitoring, and
controlling ECHONET Lite home-energy devices that are specific to my home. It uses
[`futomi/node-echonet-lite`](https://github.com/futomi/node-echonet-lite) for
UDP/LAN communication directly through the web application and provides a
Dockerized React UI.

<img width="1622" height="1466" alt="Screenshot 2026-10-21 at 0 57 33" src="https://github.com/user-attachments/assets/2bddfdcc-0c63-4a9d-b298-c6b19c703227" />

I have a Daiwa House pre-built (建売り) home which came with:

- Panasonic ホームナビゲーション
- Panasonic Enefarm
- ELIIY POWER iE5 Link
- Solar panels

I wanted a means to view and control some/all of these devices with my computer/smartphone.

This is an amateur project designed to fulfill only my own needs with my own devices, however forks/contributions are welcome.

Use this project at your own risk, you must read AND AGREE to the disclaimer at the end of this README, or in the separate DISCLAIMER file in this repository, before using this software.

## Install

Node.js 24.15 or newer is required. The application uses Node's built-in
`node:sqlite` module, so no native SQLite package or platform-specific build is
needed.

```bash
npm install --ignore-scripts
```

The `--ignore-scripts` flag avoids possible native `serialport` build failures when you
only need ECHONET Lite over LAN/IPv4. `node-echonet-lite` binds UDP port `3610`,
so stop other ECHONET clients before using this tool.

## ECHONET integration

The TypeScript web server talks to ECHONET Lite devices directly through
`lib/echonet-service.ts`. It keeps one UDP client open and serializes reads,
writes, and discovery through a priority queue, so frequent dashboard refreshes
do not launch extra Node processes or repeatedly compete for UDP port `3610`.
Device commands and scheduled automation use this same in-process service.

For a local production-style run, compile the backend and UI before starting
the emitted server:

```bash
npm run build:server
npm run build:ui
npm start
```

Production runs `dist/server.js`; backend TypeScript sources are not interpreted
at runtime.

The integrated status service reads:

- solar instantaneous generation: `0x027901 / 0xE0`
- battery instantaneous power: `0x027D01 / 0xD3`
- battery remaining charge: `0x027D01 / 0xE4`
- battery working status: `0x027D01 / 0xCF`
- charging profile: `0x027D01 / 0xF0`
- fuel cell instantaneous generation: `0x027C01 / 0xC4`
- fuel cell generation status: `0x027C01 / 0xCB`
- fuel cell hot-water level: `0x027C01 / 0xF4` (vendor EPC — this Panasonic
  Ene-Farm does not implement the ECHONET standard remaining-hot-water property
  `0xE1`, which returns `Get_SNA`; see the note on `FUEL_CELL_HOT_WATER_LEVEL` in
  `lib/adapters/echonet-codecs.ts`)

## Web UI

Overview's Energy flow card uses moving dots to show power direction, with
line thickness and dot size indicating power magnitude. Dot size scales up to
5 kW by default, or the configured Demand Guard breaker limit (amps × voltage,
before reserve) when present, and is capped above that limit. Dots fade in at the
source and shrink into the destination arrowhead. Live power changes resize dots
smoothly; flows fade when starting, stopping, or reversing direction. Motion stops for
stale or unavailable readings, hidden tabs, offscreen cards, and reduced-motion
preferences; static arrows and readings remain available.

Demand Guard restoration appears in a contextual panel below the Overview heading
and in Automation. It is hidden while protection is monitoring normally or is
disabled. An unresolved intervention, failed restoration, or unavailable protection
check keeps the panel visible. Backup Preparation policies that disallow intervention
offer a policy-review link instead of a restore action. Returning to Auto manually
skips the normal recovery threshold and delay; it does not force charging or disable
protection. Successful restoration remains visible for **30 seconds**, then the
entire panel disappears. A new intervention cancels that dismissal and reopens the
panel. If keyboard focus is inside the success panel when it disappears, focus
returns to Overview's Refresh button or Automation's Active protections heading.

The HTTP service is intentionally unauthenticated and intended only for a trusted
local network. Access it with an IPv4 or bracketed IPv6 literal, `localhost`, a
single-label LAN hostname, or a name below `.local`, `.home.arpa`, or `.internal`.
Publicly delegated FQDNs are intentionally unsupported for direct unauthenticated
HTTP access, even if they currently resolve to a private address. Supporting such
names in the future requires an authenticated HTTPS trust mechanism; do not weaken
the Host validation to expose this service through public DNS.

Use the docker-compose.yml to get started easily.

Alternatively, build and run as below:

```bash
docker build -t home-energy-battery:local .
docker volume create home-energy-battery-data
docker run -d --name home-energy-battery \
  -p 8787:8787/tcp \
  -p 3610:3610/udp \
  -v home-energy-battery-data:/data \
  --env-file .env \
  home-energy-battery:local
```

Example `.env`:

```bash
TZ=Asia/Tokyo
PORT=8787
# Optional request timeout for the in-process ECHONET client
ECHONET_TIMEOUT_MS=15000
# Optional LAN interface address when automatic selection is unsuitable
# ECHONET_NETIF=10.0.0.20
```

`TZ` is applied by the container entrypoint at startup. Device addresses are
configured from System and saved in the `home-energy-battery-data`
Docker volume.

Open:

```text
http://docker-host:8787/
```

The Web UI has live graphs, status widgets, battery profile settings,
osaifu-mode charge/discharge windows, discharge limit, direct charge/discharge
actions, schedules, device discovery, and simple historical recording.

### UI development (simulator only)

The React UI is the sole application interface. It includes a today-focused Overview,
historical Reports, verified Battery controls and schedules, Disaster Prep, Automation,
and routed System administration in English and Japanese. Start its
development environment with:

```bash
npm run dev:ui
```

This is the only supported command for UI development. It creates a temporary
data directory, forces the device simulator, disables external I/O, and starts:

- React/Vite UI: `http://127.0.0.1:5173/ui/`
- simulated API: `http://127.0.0.1:8797/`

The UI displays a persistent simulated-environment banner. The launcher refuses
the production API port, a real device adapter, a non-temporary data directory,
or enabled external I/O. Do not point Vite at the household instance or copy
production addresses, databases, credentials, or notification recipients into
development fixtures.

Run the frontend quality gates with:

```bash
npm run typecheck:ui
npm run lint:ui
npm run test:ui
npm run test:ui:browser
npm run test:ui:visual
npm run build:ui
```

Run all TypeScript and backend checks with:

```bash
npm run check
npm run test:server
```

The production build is written to `public/ui/` and is generated during the
Docker image build. `/` redirects to the React application at `/ui/`. Visual
fixtures write simulator screenshots and a manifest under `test-results/ui-visual/`.

Adaptive Charging includes an Away Schedule for exact From/Until periods. Future
periods can be edited or deleted, while an active period can be ended with Back
Home or extended. Completed periods are hidden from the management table but
remain in SQLite so Away demand can be learned separately from normal household
demand and reused in later charging plans.

Automation → Away schedule includes an opt-in **Use 0% minimum reserve while
away** preference, disabled by default. It reads and durably saves the actual
battery reserve before writing 0%, verifies the setting, and restores the saved
value at the exact return time or Back Home. Extensions and touching periods
share the original snapshot. Recovery and retries run independently of Adaptive
Charging, including after a restart; failed restoration remains visible on the
Automation and Battery pages. Backup Preparation restores/suspends the Away
override. Deliberate manual or scheduled reserve changes take priority for the
remaining continuous Away period. The saved value is tied to its battery host.
Restoring a reserve setting does not recharge the battery; planning preserves
the actual SOC even when it is below the restored reserve.

For a configured ENE-FARM, each Away period now has its own generation assumption.
Scheduled periods initially predict no generation. After departure, a rolling
24-hour window with at least 90% measured coverage, no gap over one hour, fresh
readings, and no material generation supports continuing that expectation.
Generation above 10 W withdraws the off assumption immediately; 30 minutes of
covered generation selects the normal ENE-FARM model while household demand
continues using Away assumptions. Later quiet periods can revise that decision.
Missing or stale observations use the baseline forecast rather than confirming
zero. Evidence survives restarts and extensions, and resets on device replacement
or a changed departure time. The Automation view explains the assumption in
English and Japanese.

Provisional Away periods suppress the P20/median expectation while retaining the
baseline P80 estimate for headroom. A full, fresh, well-covered quiet cycle also
sets the upper scenario to zero for the rest of the Away period; stale readings
or renewed generation restore the baseline allowance. This is a policy scenario,
not an empirically calibrated zero-P80 forecast. Historical-support checks remain
in place. The adjustment ends at the exact return time, independently of the
household-demand return buffer. No ENE-FARM commands are issued.

Headroom cannot reduce the charge target below the low-generation energy needed
to reach the next discounted window (or the end of the planning horizon), subject
to the configured maximum SOC. Remaining space still accommodates forecast
surplus. Insufficient charging time/power is reported as a shortfall.

Ene-Farm generation forecasts also use the observed 0–5 hot-water level for
targets up to six hours ahead. Historical days must match the tank level at the
equivalent **forecast origin**, not at the future target time. At least four
matching days and a level reading no older than 45 minutes are required;
otherwise the existing time/season/temperature/occupancy/state forecast is used.
The level is not treated as a calibrated volume or a fixed amount of electricity.
Charging uses the P80 generation forecast to preserve headroom after covering
the bridge to the next charging window. Plan diagnostics expose
`fuelCellModel.recentHotWaterLevel` and `hotWaterConditionedSlotCount`.

Adaptive Charging continues using a still-fresh cached solar forecast after a
temporary provider failure, with a visible warning and retries backed off from
one minute to thirty minutes. Stale forecasts and timezone incompatibilities
still block charging. If Ene-Farm is actively influencing a plan but a target
half-hour has fewer than four historical days, that plan is unavailable rather
than assuming unknown generation is zero for battery headroom.

Demand history, solar calibration and ENE-FARM forecasting use the start of
each half-hour rollup for the forecast bucket and the observation timestamp
for freshness. Solar calibration weights readings within each bucket by their
covered seconds. A measured zero counts as data. A missing reading contributes
no coverage. Battery learning requires recorded energy coverage, so older
rollups without it cannot establish a reliable charge or discharge rate.

Backtest engine version 3 pairs each energy value with its own coverage and
ignores coverage without a matching reading. It scores the same plan snapshot
versions as engine 2. It evaluates plan components over the same sunset
period, checks measurement coverage, and excludes unsupported older plan
snapshots. Ene-Farm scores use one forecast per target interval, the latest issue
available at least thirty minutes before the interval, with at least 80% measured
energy coverage. Unmeasurable intervals are excluded after two days; older
outcomes without recorded coverage evidence are not included in these scores.
Partial rollups are prorated when clipping boundaries, assuming uniform energy
within the recorded interval. AUTO charging is bounded by the known charging
power; no discharge-power or inverter limit is invented where none is configured.

Planner model version 4 releases ENE-FARM headroom after confirmed Away silence
and prioritizes the energy bridge to the next charging window. Its snapshots
are scored separately from earlier versions. The offline fuel-cell comparison also reports Away
results by trip, trip day and inferred state, plus generation-energy error over
measurable intervals using one forecast per target. It replays evidence in time
order; these forecast metrics do not establish charging savings.

To compare the existing and hot-water-conditioned forecasts offline, export
half-hour samples from `GET /api/history?start=...&end=...` (ranges longer than
two hours return interval rollups), then run:

```bash
TZ=Asia/Tokyo npm run backtest:fuel-cell -- /path/to/history.json
```

Use the household's timezone. The input can optionally include `awayPeriods`
and a `temperatureByDay` date-to-temperature map. The backtest uses only completed
intervals available at each origin, scores future intervals with at least 80%
power coverage, and reports median-prediction MAE, P20/P80 pinball loss, and P80
coverage. It makes no network requests or live charging changes. Overlapping
forecasts are correlated, so reported interval counts are not independent trials.
See [the production-history evaluation](docs/ene-farm-hot-water-backtest.md) for
the measured benefit and limitations.

SMTP notifications are configured from System → Notifications and
are disabled by default. They can report Charging Demand Guard transitions,
schedule failures, device outages and recoveries, Adaptive Charging availability,
discounted charging-window shortfalls, and an optional low-SOC threshold.
SMTP connections are limited to ports 25, 465, and 587. Port 465 uses implicit
TLS when selected with TLS mode; ports 25 and 587 normally use STARTTLS.
Non-secret settings and delivery state are stored transactionally in
`/data/history.sqlite`. The SMTP password remains separately stored in
`/data/notification-secrets.json` and is never returned by the API.

### Final storage architecture

Application configuration and state, schedules, automation data, telemetry,
aggregates, Adaptive Charging context, and notification delivery history are all
stored in `/data/history.sqlite`. SMTP credentials remain separately stored in
`/data/notification-secrets.json` so secrets are not returned by the API.

Existing installations must run the architecture bridge release before upgrading
to this cleanup release. Confirm the bridge result through `/api/config`:
`runtime.architecture.state` and `runtime.architecture.validation.state` must be
`complete`/`passed`, and `runtime.architecture.architectureVersion` must be `1`.
This release refuses to start with an older or unversioned database instead of
accessing devices with incomplete application state. New installations create the
current architecture directly and require no migration.

The cleanup release no longer reads, writes, or imports the former JSON and JSONL
stores. They may be removed from `/data` after the bridge backup has been retained
and the cleanup release has restarted successfully. Do not remove
`history.sqlite`, `notification-secrets.json`, or the `backups/` directory.

### History storage

Telemetry, aggregates, Adaptive Charging context, automation events, and notification
delivery history are stored in `/data/history.sqlite`.

Retention is configured in System → Data & backups. Defaults preserve raw telemetry for 1,095
days, 30-minute and daily aggregates indefinitely, Adaptive Charging and automation
history indefinitely, and notification deliveries for 365 days. Automatic
maintenance runs daily and deletes old records in small batches.

## DISCLAIMER

This software is provided "as is" without warranty of any kind, express or implied.
Use at your own risk. The author is not responsible for any damage, loss, or
injury resulting from the installation, operation, or misuse of this project.

This project is intended for personal, experimental, and non-commercial use only.
Users are responsible for complying with local laws, safety requirements, and
any terms that govern the devices and networks they connect to.

By using this software, you agree that the author and contributors are not liable
for any direct, indirect, incidental, special, or consequential damages arising
from its use.
