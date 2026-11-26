# Preoperative Imaging Measurement & Planning System

> Input one scheduled surgery case plus the patient's archived imaging; output preoperative plan entries where every row carries its series UID and frame number — after the surgeon confirms personally, the plan is written back to the hospital scheduling system idempotently, and the instrument nurse and preoperative discussion work from that same plan.

## Product Positioning

Orthopedic lead surgeons measure lesion long/short axes and plan screw angles on archived CT before surgery.
Today that work is spread across an Excel plan sheet, PPT screenshots and verbal handover — nothing records
*which series and which slice* a number came from, and a revised plan has to be re-sent by hand. This system
threads the case, archived series, image measurements, plan entries, surgeon confirmation and scheduling
write-back into one closed loop: **every measured value carries its provenance, every confirmation has an
accountable person, and no write-back ever duplicates**. It serves orthopedic lead surgeons, instrument
nurses, OR head nurses, department QC / internal audit, and the hospital IT team.

## Core Capabilities

- **Case board first.** Today's cases come from three real hospital intake shapes (read-only SQL view / xlsx file delivery / scheduling REST API), normalized into one case record. Each case carries a status badge; "written back" is lit only by a real receipt from the scheduling system — no receipt means "write-back failed", never green.
- **Measure directly on archived images.** The patient's archived series and a slice load into the browser; three tools (two-point length / bi-directional angles / elliptical ROI) read out millimetres and angles converted from DICOM pixel spacing. Points are stored in image pixel coordinates, so zoom and pan still point at the same slice and the same spot.
- **Every value keeps its provenance.** Each plan entry records series UID, instance UID and frame number and can be clicked back to the archive; when the frame number is unavailable it is explicitly labelled "series-level (no frame number)" instead of pretending to be more precise.
- **Measured only where it belongs.** The review and confirm steps grey out the measurement tools and say why; every measurement is tagged as produced in this step, produced in another step, or pending review, so leftovers never slip silently into the plan.
- **The confirm layer makes responsibility explicit.** Red rejections state which rule failed, what is missing, the source document and clause, and how to fix it; amber hints are shown but never block. If the signed-in staff code is not this case's surgeon the button is disabled, and without the second identity identifier the confirm entry point does not appear at all.
- **Write-back never duplicates and never drops.** Idempotency key `plan/{case_id}/{plan_version}` plus a backoff retry queue (1s / 4s / 16s, at most 3 attempts, the same key every time). When the retries are exhausted the plan goes to a dead letter with every entry preserved for manual replay.
- **The audit trail is answerable; exports are de-identified by default.** The audit table is append-only (database triggers reject `UPDATE` / `DELETE`) and business actions and audit rows commit in one transaction. All export surfaces share one field whitelist and one gate: patient name and encounter number appear only on an explicit opt-in, and that opt-in itself writes an audit row.
- **Preoperative discussion conclusions reach the record.** The conclusion is posted to the hospital record interface under the local contract; only a receipt carrying `consult_note_id` counts as filed. If the interface is busy the conclusion waits in a pending queue and never blocks plan confirmation.
- **The plan card is a sheet you can print.** One page with the case header, the entry table (evidence granularity, "series UID · frame number" in copyable monospace) and three signature slots (surgeon / instrument nurse / circulating nurse), laid out for A4 — de-identified by default; including identifiers leaves an audit row.
- **Measured savings are reported only where they were measured.** The machine side (retrieve → lay out → measure → confirm → write back) measures a median of **6.6 ms per case** over 5 cases × 5 rounds (`reports/benchmark.json`). The manual-baseline collection package is in place but **not yet collected**, so the "40 minutes down to 6 minutes" figure remains an estimate and is not presented as a result.

## Quick Start

Requires **Node.js ≥ 22.6**. There are no third-party dependencies, so `npm install` installs nothing.

```bash
git clone <repository-url>          # or unpack the delivery package
cd preop-imaging-plan
cp .env.example .env                # archive / scheduling / record credentials
npm run doctor                      # deployment self-check; non-zero exit on blockers
npm start                           # resident service
```

Open **http://127.0.0.1:8787/** in a browser — the first screen is the case board for the current scheduling
day; selecting a case loads that patient's archived series into the viewport.

To walk the whole loop without a PACS, start the local demo archive stub (synthetic images, no patient data):

```bash
node scripts/dev-archive-stub.mjs --port 8799
SCHEDULING_FILE_DIR=tests/conformance DICOMWEB_BASE_URL=http://127.0.0.1:8799/dicom-web DICOMWEB_TOKEN=demo-token npm start
```

Verify the pipeline and the test suite:

```bash
npm test                                                  # unit tests
npm run slice -- tests/samples/case-sample.json          # vertical slice → out/plan-entries.csv
```

All credentials are read from environment variables only — never stored in the database, never logged, and
only ever sent to trusted (same-origin) roots. The complete configuration table, every CLI subcommand and
HTTP endpoint, the error / degradation table, the rules table with its document-and-clause references, and
the acceptance checklist are in the Chinese README.

## Repository Structure

| Path | Purpose |
|---|---|
| `server/src/` | Server implementation: domain model, three intake adapters, rule engine, storage, events, HTTP API, CLI |
| `web/src/` | Browser front-end: case board, viewport, plan-entry list, confirmation layer |
| `scripts/` | CLI scripts, live-path checks (real HTTP / real MySQL protocol), screenshot capture |
| `tests/` | Sample data, gold-standard fixtures, stress set, conformance fixtures |
| `docs/` | Deployment, data contract, design notes, benchmarks, visual targets and real screenshots |
| `design-system/` | Design tokens (color, type scale, spacing, motion) |
| `deploy/` | systemd unit for on-premise deployment (non-root, credentials via `EnvironmentFile`) |
| `Dockerfile`, `docker-compose.yml` | Container image and single-host compose file (port published to `127.0.0.1` only) |
| `reports/`, `out/` | Generated run reports and artifacts (CSV, plan card HTML) |

Full documentation: see README.md (Chinese)

---

## Follow Us

Scan the QR code to follow our official account for updates and community access:

![Follow Us](qrcode.jpg)