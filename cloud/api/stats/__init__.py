"""GET /api/stats?group=1&days=7 for the statistics page (app/stats.html).

Returns {"alarms": [{band, at, stage, prev, reason, hops}, ...], "server_time"} for the last
`days` days (1..30) from table "alarms", oldest first. Copies of the same alarm (the band
re-sends it until the teacher band ACKs) are merged: same band, stage, prev and reason
within 10 s count once.
"""
import json
import os
import time

import azure.functions as func
from azure.data.tables import TableServiceClient

MAX_MS = 9_999_999_999_999
LIMIT = 5000
_svc = None


def svc():
    global _svc
    if _svc is None:
        _svc = TableServiceClient.from_connection_string(os.environ["TABLES_CONN"])
    return _svc


def merge_copies(alarms):
    """alarms sorted by time -> without re-sent copies."""
    out, last = [], {}
    for a in alarms:
        key = (a["band"], a["stage"], a["prev"], a["reason"])
        if key in last and a["at"] - last[key] < 10_000:
            continue
        last[key] = a["at"]
        out.append(a)
    return out


def to_alarm(row):
    d = json.loads(row.get("data") or "{}")
    return {"band": row.get("band", -1), "at": int(row["at"]), "stage": d.get("stage", 0),
            "prev": d.get("prev", 0), "reason": d.get("reason", 0), "hops": d.get("hops", 0)}


def main(req: func.HttpRequest) -> func.HttpResponse:
    group = req.params.get("group", "1")
    days = req.params.get("days", "7")
    if not group.isdigit() or not days.isdigit():
        return func.HttpResponse("bad group or days", status_code=400)
    now = int(time.time() * 1000)
    since = now - min(max(int(days), 1), 30) * 24 * 3600 * 1000
    flt = f"PartitionKey eq '{group}' and RowKey lt '{MAX_MS - since:013d}~'"
    rows = []
    for r in svc().get_table_client("alarms").query_entities(flt, results_per_page=1000):
        rows.append(to_alarm(r))
        if len(rows) >= LIMIT:
            break
    rows.sort(key=lambda a: a["at"])
    body = json.dumps({"alarms": merge_copies(rows), "server_time": now, "truncated": len(rows) >= LIMIT})
    return func.HttpResponse(body, mimetype="application/json", headers={"Cache-Control": "no-store"})
