"""Run on a trusted scheduler host with a local mail relay."""
import argparse
from datetime import datetime, time, timedelta
from email.message import EmailMessage
from email.headerregistry import Address
import json
import math
import os
from pathlib import Path
import subprocess
from zoneinfo import ZoneInfo

ZONE = ZoneInfo("Africa/Johannesburg")
QUERY = """
SELECT json_build_object(
  'snapshot', statement_timestamp(),
  'events', COALESCE((SELECT json_agg(e ORDER BY at) FROM ug_digest.events e
    WHERE at >= :'start'::timestamptz AND at < :'cutoff'::timestamptz), '[]'),
  'assets', COALESCE((SELECT json_agg(a ORDER BY id) FROM ug_digest.assets a), '[]'),
  'mileage', (SELECT row_to_json(m) FROM ug_digest.mileage m)
);
"""


def bounds(day):
    return (datetime.combine(day, time(), ZONE),
            datetime.combine(day, time(17), ZONE))


def read_snapshot(start, cutoff):
    return json.loads(subprocess.run(
        ["psql", "-X", "-w", "-At", "-v", "ON_ERROR_STOP=1",
         "-v", f"start={start.isoformat()}", "-v", f"cutoff={cutoff.isoformat()}"],
        input=QUERY, text=True, capture_output=True, check=True, timeout=45,
        encoding="utf-8", env={**os.environ, "PGCLIENTENCODING": "UTF8"},
    ).stdout)


def parse(value):
    return datetime.fromisoformat(value).astimezone(ZONE)


def label(row, fields=("id", "name", "job", "holder")):
    return " | ".join(" ".join(str(row.get(key) or "Unknown").split())[:160]
                      for key in fields)


def mileage_lines(source, start, cutoff, returns):
    try:
        rows = json.loads(source["payload"])
        if not isinstance(rows, list):
            raise ValueError()
        today = [row for row in rows if start <= parse(row["returnTime"]) < cutoff]
        distances = [float(row["distanceKm"]) for row in today]
        if any(not math.isfinite(km) or km < 0 for km in distances):
            raise ValueError()
        if sorted(str(row["vehicleId"]).upper() for row in today) != sorted(
            str(row["id"]).upper() for row in returns
        ):
            raise ValueError()
        carry = [(row, km) for row, km in zip(today, distances)
                 if row.get("checkoutTime") and parse(row["checkoutTime"]) < start]
        unknown = sum(not row.get("checkoutTime") for row in today)
        return [
            f"Matched completed trips: {len(today)} | Logged whole-trip mileage: {sum(distances):g} km",
            f"Carry-in trips started before midnight: {len(carry)} | Whole-trip mileage: {sum(km for _, km in carry):g} km",
            f"Trips with unknown start time: {unknown}",
            f"Mileage record updated: {parse(source['updated_at']):%Y-%m-%d %H:%M:%S} SAST",
        ]
    except (TypeError, ValueError, KeyError, AttributeError, OverflowError):
        return ["Completed trip mileage unavailable or inconsistent with recorded returns."]


def render(snapshot, start, cutoff):
    lines = [f"UG Tracker | {start:%Y-%m-%d} | 00:00 up to 17:00 SAST",
             "Cartrack GPS mileage is unavailable in this digest."]
    if snapshot is None:
        return "\n".join(lines + ["Tracker database unavailable. Counts and mileage unavailable."])
    observed = parse(snapshot["snapshot"])
    lines.append(f"Database snapshot and current allocations: {observed:%Y-%m-%d %H:%M:%S} SAST")
    for vehicle, heading in [(True, "Vehicles"), (False, "Tools")]:
        lines += ["", heading]
        events = [row for row in snapshot["events"] if row["vehicle"] == vehicle]
        returns = [row for row in events if row["action"] == "RETURN"]
        lines.append(f"{'Dispatches' if vehicle else 'Checkouts'}: {len(events) - len(returns)} | Returns: {len(returns)}")
        for row in events:
            lines.append(f"{parse(row['at']):%H:%M} {row['action']} | {label(row)}")
        if vehicle:
            lines.extend(mileage_lines(snapshot["mileage"], start, cutoff, returns))
        open_rows = [row for row in snapshot["assets"]
                     if row["vehicle"] == vehicle and row["status"] == "Checked Out"]
        overdue = [row for row in open_rows if row["due"] and parse(row["due"]) < observed]
        lines.append(f"Currently allocated: {len(open_rows)} | Overdue: {len(overdue)}")
        for row in open_rows:
            timing = "Due time unavailable"
            if row in overdue:
                hours = (observed - parse(row["due"])).total_seconds() / 3600
                timing = f"Overdue by {hours:.1f} h"
            elif row["due"]:
                timing = f"Due {parse(row['due']):%Y-%m-%d %H:%M} SAST"
            lines.append(f"{label(row)} | {timing}")
        damaged = [row for row in snapshot["assets"] if row["vehicle"] == vehicle
                   and (row["condition"] == "Damaged" or row["status"] in {"Damaged", "In Repair"})]
        lines.append(f"Damaged or in repair: {len(damaged)}")
        lines.extend(label(row, ("id", "name", "job", "holder", "status", "condition")) for row in damaged)
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true", help="Print synthetic data without connecting or sending")
    args = parser.parse_args()
    now = datetime.now(ZONE)
    start, cutoff = bounds(now.date())
    if args.dry_run:
        print(render({"snapshot": cutoff.isoformat(), "events": [], "assets": [],
                      "mileage": None}, start, cutoff))
        return
    if now < cutoff or now >= cutoff + timedelta(hours=1):
        return
    recipient = Address(addr_spec=os.environ["UG_DIGEST_RECIPIENT"])
    sender = Address(addr_spec=os.environ["UG_DIGEST_SENDER"])
    marker = Path(os.environ["UG_DIGEST_STATE"]) / start.date().isoformat()
    try:
        snapshot = read_snapshot(start, cutoff)
    except (subprocess.SubprocessError, OSError, ValueError):
        snapshot = None
    message = EmailMessage()
    message["From"], message["To"] = sender, recipient
    message["Subject"] = f"UG Tracker daily report | {start:%Y-%m-%d}"
    message.set_content(render(snapshot, start, cutoff))
    try:
        with marker.open("x") as claim:
            claim.write("Delivery attempted. Check relay logs before retrying.\n")
            claim.flush()
            os.fsync(claim.fileno())
    except FileExistsError:
        return
    subprocess.run(["/usr/sbin/sendmail", "-i", "--", recipient.addr_spec],
                   input=message.as_bytes(), check=True, timeout=60)


if __name__ == "__main__":
    main()
