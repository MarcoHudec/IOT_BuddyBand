# BuddyBand – Architecture (as built)

Version 2 · 3 Dec 2026 · status: **describes the system as it runs today** (firmware protocol v2,
`main` after PR #9). Version 1 (14 Nov) was the team's proposal; where the build differs from that
plan, §4 and §9 say what changed and why.

Deadline: **Wed 9 Dec 2026** (code, report ≤ 7 pages, poster, demo).

Related documents: [`protocol.md`](protocol.md) (packets, topics), [`cloud-setup.md`](cloud-setup.md)
(Azure step by step), [`../gateway/README.md`](../gateway/README.md) (Pi setup).

---

## 1. Summary

| # | Design choice | Why |
| --- | --- | --- |
| 1 | **Three tiers: BLE mesh edge → Raspberry Pi gateway → Azure** | Final project asks for sensing, communication, cloud and visualization |
| 2 | **Edge-first**: all safety logic runs on the bands and the teacher band; the Pi and the cloud only display, store and forward | Must work in a forest without internet |
| 3 | **Store-and-forward**: durable RabbitMQ queue on the Pi, acked only after IoT Hub confirmed; alarm buffer in the teacher band while MQTT is down | Shows queueing (L7) and at-least-once delivery (L2) on our own data |
| 4 | **GPS on and reported from stage 1** ("drifting"), shown only when the child is lost | A fix must exist before the link breaks; the teacher needs one coordinate, not a live map |
| 5 | **SOS = double-tap** on the MMA8452Q (hardware pulse detection) | The kit has no push button |
| 6 | **Latched alarms** (re-sent every 5 s until ACKed), random boot sequence number | An isolated child's alarm must still arrive when it comes back |
| 7 | **MQTT Last Will** for the teacher band, retained per-band status, one RabbitMQ user per client | The app knows at once when the teacher band is gone (L4) |
| 8 | **Phone hotspot as the single network** (Pi, teacher band, teacher phone) | Gives internet for the cloud tier outdoors |
| 9 | **One teacher app, two copies**: on the Pi (works offline, can recall) and on Azure Static Web Apps (reachable from anywhere, statistics) | Same code; the data source is chosen at start |

Rule of thumb for the report: **anything that protects a child in real time runs without
internet; the cloud gets what is useful after the fact or far away.**

---

## 2. Hardware (IOT-BOX 4)

| Item | Qty | Use |
| --- | --- | --- |
| ESP32 DevKit V4 (WROOM-32D) | 4 | 3 child bands (ID 1–3) + teacher band (ID 0) |
| Raspberry Pi 4 (#47) | 1 | Gateway. **Do not change the Pi password** (device-list rule) |
| SparkFun MMA8452Q accelerometer (I²C) | 3 | SOS double-tap |
| GPS (Adafruit Ultimate GPS, MediaTek PA6H, 9600 baud) | 3 | last coordinate of a lost child |
| Reed switch + magnet | 3 | clasp opened → tamper alarm |
| Piezo | 4 | warnings on the bands, alarms on the teacher band |
| LEDs green / yellow / red + 330 Ω | 3 | teacher band only: group state |
| Breadboards | 4 | one per board (4th added 3 Dec) |
| USB power banks | team-owned | mobile power for the bands |

**Boards as wired (3 Dec):**

| Board | Parts |
| --- | --- |
| 0 – teacher band | piezo, 3 LEDs, Wi-Fi to the Pi |
| 1 – child band | MMA8452Q, piezo (no GPS, no reed) |
| 2 – child band | GPS, MMA8452Q, piezo (reed input on 27; reed wiring not checked on 3 Dec) |
| 3 – child band | GPS, MMA8452Q, piezo (no reed) |

Battery level is not measurable on the DevKit → STATUS sends `255`. For the demo the bands are carried
in a pouch / armband with a power bank (a breadboard on a wrist is not realistic – state it in the report).

### 2.1 Pin map (ESP32 DevKit 38-pin; strapping pins 0/2/5/12/15 avoided)

| Function | Part pin | ESP32 GPIO | Notes |
| --- | --- | --- | --- |
| I²C SDA / SCL | MMA8452Q SDA / SCL | 21 / 22 | address 0x1D; INT1 not wired (polled every 20 ms) |
| GPS TX → ESP RX | GPS TX | 16 (UART2 RX) | 9600 baud NMEA |
| ESP TX → GPS RX | GPS RX | 17 (UART2 TX) | |
| GPS power | GPS EN | 25 | optional: left open, the PA6H stays on (no cold start after stage changes) |
| Reed switch | one lead | 27 | `INPUT_PULLUP`, other lead to GND; open clasp = HIGH |
| Piezo | + | 14 | `tone()`; − to GND |
| Power | 3V3 / GND | – | all sensors on 3V3 (the MMA8452Q must never get 5 V) |

Teacher band: piezo on 14; LEDs green / yellow / red on 25 / 26 / 27 via 330 Ω to GND.

Hardware check: `pio run -e hwtest_band -t upload` (firmware/src/hwtest) – I²C scan, MMA8452Q ID, GPS baud
and RX/TX auto-detect, reed, piezo pin scan. The GPS has no backup battery: every power-on is a cold start.
On the PA6H the red `FIX` LED blinks every second while searching and every 15 s with a fix.
**Open:** no GPS fix yet (only tested indoors); time-to-first-fix outdoors not measured.

---

## 3. System architecture

```mermaid
flowchart LR
  subgraph EDGE["Tier 1 – Mesh edge (BLE 4.2 advertising, managed flooding)"]
    B1["Child band 1<br/>accel + piezo"]
    B2["Child band 2<br/>GPS + accel + piezo + reed"]
    B3["Child band 3<br/>GPS + accel + piezo"]
    T["Teacher band (ID 0)<br/>piezo + LEDs<br/>BLE sink + MQTT client<br/>alarm buffer"]
    B1 <-->|BLE adv| B2 <-->|BLE adv| B3
    B1 <-->|BLE adv| T
    B2 <-->|BLE adv| T
    B3 <-->|BLE adv| T
  end

  subgraph GW["Tier 2 – Gateway (Raspberry Pi 4)"]
    R["RabbitMQ 4.0<br/>MQTT :1883 · Web MQTT :15675<br/>AMQP :5672 · arrival timestamp"]
    APP["app_server.py :8080<br/>teacher app (local copy)"]
    LOG["event_logger.py<br/>→ daily CSV"]
    FWD["cloud_forwarder.py<br/>queues cloud.outbox + cloud.status"]
    R -- AMQP --> LOG
    R -- AMQP --> FWD
  end

  subgraph CLOUD["Tier 3 – Azure"]
    HUB["IoT Hub (S1)<br/>device buddyband-gw"]
    BLOB["Blob container alarms<br/>(route: kind = alarm)"]
    FN["Function ingest<br/>(Event Hub trigger)"]
    TAB["Table Storage<br/>latest · alarms"]
    SWA["Static Web App (Free)<br/>teacher app + statistics<br/>API /api/state · /api/stats"]
    HUB -- route --> BLOB
    HUB -- built-in endpoint --> FN --> TAB
    SWA -- reads --> TAB
  end

  T -- "Wi-Fi, MQTT JSON, LWT" --> R
  FWD -- "MQTT over TLS, at-least-once" --> HUB
  PHONE["Teacher phone (hotspot)"] -- "MQTT over WebSocket<br/>live + recall" --> R
  PHONE -- "HTTP" --> APP
  PHONE -. "HTTPS, poll every 3 s" .-> SWA
```

### 3.1 Responsibilities per tier

| Concern | Child band | Teacher band | Pi gateway | Cloud |
| --- | --- | --- | --- | --- |
| Neighbour RSSI, median filter, neighbour list | ✅ | ✅ | | |
| Stage 0–2 decision | ✅ local, instant beep | | | |
| Stage 3 (isolation) | ✅ local | ✅ no message for 8 s | | |
| Relay / ACK / retry / latch | ✅ relay, retry | ACKs, never relays | | |
| Alarm to the teacher | | ✅ piezo + LEDs, no network needed | ✅ teacher app (local copy) | ✅ teacher app (cloud copy) |
| Recall command | beeps | floods CMD | ✅ button in the local app | ❌ (no path back to the band) |
| Last coordinate of a lost child | sends GPS from stage 1 | forwards | ✅ app shows it | ✅ app shows it |
| Raw log of every message | | | ✅ CSV per day | |
| History, statistics | | | | ✅ tables + statistics page |

---

## 4. Design decisions – status

D1–D8 come from `protocol.md` §2, D9–D14 were added in the review (v1 of this document).

| ID | Decision | Status today |
| --- | --- | --- |
| D1 | Broadcast advertising (no connections) | ✅ as planned; classic ESP32 has one advertising set → TX queue with 300 ms slots |
| D2 | 1-byte node / group ID | ✅ |
| D3 | Five message types | ✅ STATUS, ALARM, GPS, ACK, CMD. Alarm reasons: 1 stage change, 2 tamper, 3 SOS; 0 = isolation seen by the teacher band (MQTT only). Planned "fall" reason not built |
| D4 | Managed flooding | ✅ random boot `seq`, TTL 3, jitter 5–30 ms, duplicate cache 32. Slots stay at 300 ms (200 ms not tested) |
| D5 | End-to-end ACK | ✅ for ALARM (retry 1 s, 6 tries, then latched every 5 s). GPS and STATUS are not acknowledged (periodic anyway) |
| D6 | Binary over the air, JSON over MQTT | ✅ v2: STATUS carries the 4 strongest neighbours (20-byte packet, limit 24) |
| D7 | Isolation by teacher timeout | ✅ 8 s; published as alarm reason 0. Teacher band offline → LWT `teacher/online = false`, shown in the app (no separate Pi watchdog) |
| D8 | Serial debug, USB fallback for the teacher band | Wi-Fi and BLE on one radio work together (modem sleep) → USB fallback not needed, not built |
| D9 | GPS duty cycle | ✅ changed 2 Dec: GPS on and **sent from stage 1** (every 15 s, from stage 2 every 5 s), off 60 s after returning to stage 0. Fixes older than 254 s are not sent |
| D10 | Stage logic with hysteresis | ✅ see §4.1; thresholds still provisional |
| D11 | MQTT QoS / LWT / retained | ✅ QoS 0 (PubSubClient). Changed 2 Dec: the teacher band ACKs at once and keeps up to 24 alarms in RAM until `publish()` succeeds; late ones carry `delay_ms`. Status retained per band |
| D12 | Security | ✅ RabbitMQ users `teacher-band`, `app`, `logger`, `forwarder`, `nodered` (watch tool), `admin`, with topic permissions; IoT Hub over TLS + SAS. Packet HMAC not built. **Cloud app has no login** (removed for the demo) |
| D13 | Privacy | GPS leaves the band from stage 1 and only the newest position per band is kept in the app; no child names on bands or in the cloud (names live in the Pi's `config.json`). Not done: 30-day retention (no lifecycle policy on the storage account) and login → anyone with the URL can read the cloud app |
| D14 | Kafka not used | ✅ ~2 msg/s; RabbitMQ gives MQTT *and* AMQP with one broker on a Pi |

### 4.1 Stage logic (WP1, `firmware/lib/stage/stage.h`)

Per neighbour (keyed by `tx`): median of the last 10 RSSI samples; it counts only with ≥ 5 fresh samples.

| Stage | Enter when (held for dwell time) | Dwell | Back to a lower stage when |
| --- | --- | --- | --- |
| 0 complete | a neighbour with median ≥ `T_near` (−70 dBm) | – | – |
| 1 drifting | none ≥ `T_near`, one ≥ `T_far` (−85 dBm) | 5 s | a neighbour ≥ `T_near + 3 dB` for 3 s |
| 2 critical | none ≥ `T_far`, but something heard in the last 4 s | 5 s | a neighbour ≥ `T_far + 3 dB` for 3 s |
| 3 isolated | nothing from the own group for 8 s | – | any neighbour with enough samples → critical |

`T_near` / `T_far` are **provisional** (indoor tests 14 Nov: reception floor ≈ −95 dBm); the outdoor,
body-worn calibration (X1) is still open. Tamper and SOS raise an alarm independently of the stage.

---

## 5. Gateway and cloud

### 5.1 What goes where

| Data | Pi | Cloud | Reason |
| --- | --- | --- | --- |
| STATUS (every 2 s per band) | ✅ all | thinned: 1 per band every 30 s + every stage change | the cloud app needs children and neighbours; the full rate has no value there |
| Alarms (incl. teacher timeout) | ✅ | ✅ all | history, statistics |
| GPS | ✅ | ✅ all | last coordinate in the cloud app |
| Teacher band online/offline | ✅ | ✅ | |
| Group summary (every 2 s) | ✅ | 1 per minute | |
| Recall command | ✅ (local app) | ❌ | needs the local network |

### 5.2 Pi (`gateway/`)

- **RabbitMQ 4.0.5** (`setup_pi.sh`): MQTT 1883 (teacher band), MQTT over WebSocket 15675 (teacher app),
  AMQP 5672, management UI 15672. The broker stamps every message with `timestamp_in_ms` on arrival
  (`rabbitmq.conf`), so the cloud gets the real event time even after an offline phase.
- **`event_logger.py`**: durable queue `buddyband.events` → one CSV per day, acked after the line is written.
- **`cloud_forwarder.py`**: durable queue `cloud.outbox` (alarms, GPS, summary, teacher online; max 20 000,
  oldest dropped) and a small `cloud.status` queue (newest minute only, so STATUS can never push alarms out).
  A message is acked only after IoT Hub confirmed it → at-least-once; `message_id` lets the cloud drop duplicates.
  Event time = broker arrival − `delay_ms`.
- **`app_server.py`**: serves the local copy of the teacher app on port 8080 with `Cache-Control: no-cache`.
- All four run as systemd services (`install_services.sh`).

### 5.3 Azure (resource group `buddyband-rg`, Azure for Students)

| Resource | Name | Tier | Job |
| --- | --- | --- | --- |
| IoT Hub | `buddyband-hub-g4` (Switzerland North) | **S1** | device `buddyband-gw` = the Pi (bands stay offline-capable); routes: `kind = 'alarm'` → blob container `alarms`, everything → built-in endpoint |
| Storage | `buddybandstore` | Standard LRS | blob archive of alarms; tables `latest` (newest row per band and kind) and `alarms` (newest first) |
| Function App | `buddyband-ingest-<sub>` | Consumption | `cloud/ingest`: IoT Hub → tables (consumer group `app`) |
| Application Insights | same name | – | logs of the function |
| Static Web App | `buddyband-app` (West Europe) | Free | `app/` + `cloud/api`: `/api/state` (live view), `/api/stats` (statistics, last 1–30 days) |

Created and redeployed by `tools/azure_deploy.sh` (`BB_SKIP_FUNC=1` = web app only); details in `cloud-setup.md`.
The Pi's `app/config.json` (MQTT password) is never deployed.

**Quota and cost:** S1 allows 400 000 messages per day; one outing with 3 bands needs ≈ 4 000
(alarms ≈ 500, summaries 480, GPS ≈ 360, thinned STATUS ≈ 2 900). F1 (free, 8 000/day) would be enough;
**S1 costs money from the student credit** → downgrade or delete the hub after the submission.
The empty table `track` is a leftover of a discarded live-track variant.

### 5.4 Teacher app (`app/`)

One code base, no build step, no external libraries (works without internet). `config.json` decides the
data source: present on the Pi (`mode: local`), absent on Azure (→ cloud mode on HTTPS); `?demo` runs a
simulated outing.

| | Local copy (Pi) | Cloud copy (Azure) |
| --- | --- | --- |
| URL | `http://<Pi IP>:8080` (phones cannot resolve `.local`) | `https://wonderful-mud-000fbb603.4.azurestaticapps.net` |
| Data | MQTT over WebSocket, every message live | polls `/api/state` every 3 s |
| Lost after | 8 s without STATUS | 75 s (STATUS only every 30 s) |
| Recall button | ✅ | ❌ |
| Statistics page | ❌ (no history on the Pi; demo preview) | ✅ `stats.html` |
| Access | phone in the hotspot | anyone with the link (no login) |

Live view: group banner, "who is with whom" graph from the neighbour lists, one card per child (stage colour
like the teacher band LEDs, signal, neighbours, connection), message feed with sound. When a child is lost,
its card shows the **last coordinate** (lat, lon, 5 decimals) and its age – nothing else. After a reload,
stored (retained) status counts as "checking" until a live message arrives.

Statistics (`stats.html`): alarms per hour / day by type, stage timeline per child, table per child.

Rules:
- The safety-critical alarm always also sounds on the **teacher-band piezo** – the app is never the only channel.
- Both copies run the same files; cache busting by a version stamp at deploy time.

---

## 6. Network

**Demo and outdoor:** the teacher's **phone hotspot** is the network. Pi (`raspberrypi47.local`, SSH alias
`buddyband-gw`), teacher band and phone join it. The teacher band finds the broker by mDNS and re-resolves
after a failed connect (the hotspot may hand out a new IP). The Pi's IP depends on the hotspot – use the IP
on the phone (e.g. `172.20.10.6` on the iPhone hotspot used on 3 Dec).

**Without internet:** everything except the cloud keeps working; `cloud.outbox` buffers and the forwarder
catches up later with the original event times.

---

## 7. Status per work package (3 Dec)

| WP | Done | Open |
| --- | --- | --- |
| WP1 neighbours & stages | neighbour table, median, stage machine with hysteresis, host tests | outdoor calibration → final thresholds (X1) |
| WP2 mesh & teacher band | flooding, duplicate cache, TX queue, ACK / retry / latch, isolation timeout, recall, alarm buffer | 200 ms slots not tested; retry 1 s is borderline over 2 hops (consider 1.5 s) |
| WP3 gateway, cloud, app | RabbitMQ setup, logger, forwarder with store-and-forward, IoT Hub, ingest, tables, teacher app (Pi + Azure), statistics | end-to-end test of the alarm buffer during an MQTT outage |
| WP4 sensors & evaluation | drivers (GPS, MMA8452Q, reed, piezo, LEDs), GPS duty cycle, SOS, tamper; all 4 boards wired and flashed | GPS fix outdoors, experiments X1–X5, wearable mounting |

### 7.1 Experiments

| ID | Question | Metric | Status |
| --- | --- | --- | --- |
| X1 | RSSI vs. distance outdoors, body-worn vs. free | median / IQR per distance → thresholds | open (indoor 5 m only) |
| X2 | Does the stage logic detect a child walking away? | detection distance and delay, false alarms per hour | open |
| X3 | Mesh reliability vs. hops | delivery ratio, retransmissions, latency | indoor, 14 Nov: relay via 1 hop gap-free, 9/9 alarms ACKed |
| X4 | End-to-end latency | band → app → cloud (broker arrival stamp, IoT Hub enqueue time) | open (timestamps now available) |
| X5 | Energy | mA with GPS off / on, power-bank runtime | open |

Data and notes: `evaluation/` (`notes.md` has one entry per run).

---

## 8. Remaining plan

| When | What |
| --- | --- |
| next session | full system test outdoors with all bands; GPS fix with bands 2 and 3; X1, X2, X4 |
| by Mon 7 Dec | report (≤ 7 pages) and poster with the measurement figures; demo script + backup video |
| Wed 9 Dec | submission (check: GitLab or GitHub) |
| after submission | downgrade or delete the IoT Hub (S1), optionally add login + retention before any real use |

---

## 9. Changes against the plan of 14 Nov (v1)

| Planned | Built | Why |
| --- | --- | --- |
| Node-RED dashboard on the Pi | own teacher app (local copy on the Pi) | one UI for Pi and cloud; Node-RED dropped |
| Azure Function → Web PubSub → live push | Function → Table Storage, app polls every 3 s | simpler, free, enough for the cloud view |
| SWA login (Entra ID) | no login | demo only; documented as a privacy gap (D13) |
| Logic App e-mail / Teams alert | not built | time; the cloud app covers remote viewing |
| IoT Hub F1 | S1 | the hub was created as S1 (reason not documented; F1 would be enough) |
| GitHub Actions deploy | `tools/azure_deploy.sh` (az CLI + SWA CLI) | deploys from the laptop, no repository secrets needed |
| Live map of a lost child | last coordinate as text | the teacher needs one position; works without internet |
| USB serial fallback for the teacher band | not needed | Wi-Fi and BLE coexist |
| LEDs on every band | teacher band only | 3 LEDs in the kit |

---

## 10. Developer setup (Milorad's laptop)

User space, no sudo:

| Tool | Version | Path / note |
| --- | --- | --- |
| PlatformIO Core | 6.2.0 | `~/.platformio/penv`, `pio` in `~/.local/bin` |
| uv | 0.13.8 | `~/.local/bin/uv` |
| Azure CLI | 2.93 | installed with `uv tool`, `~/.local/bin/az` |
| Node.js (for the SWA CLI) | 26.13.1 | `~/.local/bin` |
| Python venv (gateway tools) | 3.13 | `IOT_BuddyBand/.venv` with `pika`, `paho-mqtt`, `pandas`, `matplotlib` |
| VS Code extensions | – | `platformio.platformio-ide`, `ms-python.python`, `ms-vscode.cpptools` |

Once per laptop with sudo:

```bash
sudo usermod -aG dialout $USER          # serial access to the ESP32 (log out/in afterwards)
curl -fsSL https://raw.githubusercontent.com/platformio/platformio-core/develop/platformio/assets/system/99-platformio-udev.rules | sudo tee /etc/udev/rules.d/99-platformio-udev.rules
sudo udevadm control --reload-rules && sudo udevadm trigger
sudo apt install -y mosquitto-clients python3-venv
```

Flashing all boards: `tools/flash_by_mac.sh` (finds each board by its MAC). Credentials never go into the
repo: `firmware/src/app/secrets.h`, `app/config.json` and `~/buddyband-credentials.env` are git-ignored or
outside the repo.
