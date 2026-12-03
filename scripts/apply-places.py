#!/usr/bin/env python3
"""Copy place names and categories from beaverspot/data/places.json into the
floor files (beaverspot/data/floor-*.json), so the map can label and tint them.

    python3 scripts/apply-places.py          (from the repo root)

Safe to run again after editing places.json: it first clears every room's
"name" and "category", then sets them again.

For each place in the NAC with a room number:
  - the room is found on its floor by id or alias ("1340A" is an alias of 1340);
  - otherwise by its parent room ("1205B" -> 1205), and the sub-room is added
    to the parent's aliases so links like ?room=1205B work;
  - places listed in "alsoRooms" tint those rooms too.
When several places share one room, the one marked "primary" wins, then the
most confident, then the first in the file. Low-confidence places never label
the map (they stay searchable).

The floor files are written back in the same compact format they use now.
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SITE = ROOT / "beaverspot"
RANK = {"high": 3, "medium": 2, "low": 1}


def main():
    places = json.loads((SITE / "data/places.json").read_text())["places"]
    buildings = json.loads((SITE / "data/buildings.json").read_text())["buildings"]
    nac = next(b for b in buildings if b["id"] == "nac")
    floors = {f["floor"]: SITE / f["data"] for f in nac["floors"] if f.get("status") == "live" and f.get("data")}

    data = {}
    for fl, path in floors.items():
        text = path.read_text()
        data[fl] = (path, json.loads(text), text.endswith("\n"))
        for r in data[fl][1]["rooms"]:
            r.pop("name", None)
            r.pop("category", None)

    def find(fl, room):
        """(map room, how) for a published room number on floor fl."""
        if fl not in data or not room:
            return None, "floor not mapped"
        rooms = [r for r in data[fl][1]["rooms"] if r["type"] == "room"]
        q = room.upper()
        for r in rooms:
            if r["id"].upper() == q or q in (a.upper() for a in r.get("aliases", [])):
                return r, "id"
        parent = re.sub(r"[A-Z]+$", "", q)
        if parent != q:
            for r in rooms:
                if r["id"].upper() == parent:
                    if q not in (a.upper() for a in r.get("aliases", [])):
                        r.setdefault("aliases", []).append(q)
                    return r, "parent"
        return None, "not on map"

    claims = {}      # id(map room) -> [(score, order, place, room)]
    missing = []
    for order, p in enumerate(places):
        if p.get("building") != "nac" or p.get("floor") is None:
            continue
        targets = []
        if p.get("room"):
            r, how = find(p["floor"], p["room"])
            if r is not None:
                targets.append((r, 2))
            else:
                missing.append((p["floor"], p["room"], p["name"], how))
        for extra in p.get("alsoRooms", []):
            r, how = find(p["floor"], extra)
            if r is not None:
                targets.append((r, 1))      # direct room beats an "also" room
            else:
                missing.append((p["floor"], extra, p["name"] + " (alsoRooms)", how))
        if RANK.get(p.get("confidence"), 1) < 2:
            continue                        # low confidence: searchable only
        for r, direct in targets:
            score = (1 if p.get("primary") else 0, direct, RANK.get(p.get("confidence"), 1))
            claims.setdefault(id(r), []).append((score, -order, p, r))

    named = {}
    for cl in claims.values():
        cl.sort(key=lambda c: (c[0], c[1]), reverse=True)
        _, _, p, r = cl[0]
        r["name"] = p["name"]
        r["category"] = p["category"]
        named.setdefault(p["floor"], []).append(r["id"])

    for fl, (path, d, nl) in data.items():
        out = json.dumps(d, separators=(",", ":"))
        path.write_text(out + ("\n" if nl else ""))

    for fl in sorted(named, key=float):
        print("floor %s: %d named rooms" % (fl, len(named[fl])))
    if missing:
        print("\nNot on the map (still searchable, linked to the floor):")
        for m in missing:
            print("  floor %s room %s  %s  [%s]" % m)


if __name__ == "__main__":
    sys.exit(main())
