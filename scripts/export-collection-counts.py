#!/usr/bin/env python3
"""
Export Rijksmuseum per-notation artwork counts from vocabulary.db to CSV.

Usage:
    python scripts/export-collection-counts.py [--vocab-db path/to/vocabulary.db] [--output data/rijksmuseum-counts.csv]

Output CSV format:
    notation,count
    73D82,147
    25F23,89
    ...

Beside the CSV it writes <name>.as-of: the source's harvest date (YYYY-MM-DD),
which build-counts-db.py stores as the collection's counts_as_of.
"""

import argparse
import csv
import os
import re
import sqlite3
import sys


def export_counts(vocab_db_path: str, output_path: str):
    if not os.path.exists(vocab_db_path):
        print(f"Error: vocabulary.db not found at {vocab_db_path}", file=sys.stderr)
        sys.exit(1)

    conn = sqlite3.connect(f"file:{vocab_db_path}?mode=ro", uri=True)
    as_of = source_date(conn)

    # Detect schema
    cols = {row[1] for row in conn.execute("PRAGMA table_info(mappings)").fetchall()}
    has_int = "field_id" in cols

    # The `subject` mapping field aggregates classifications + depicted
    # places/persons/events/groups. Filter on type='classification' so
    # non-Iconclass rows (e.g. places with leaked WKT POINT in `notation`,
    # see rijksmuseum-mcp-plus#328) cannot pollute the export.
    if has_int:
        fid_row = conn.execute("SELECT id FROM field_lookup WHERE name = 'subject'").fetchone()
        if not fid_row:
            print("Error: no 'subject' row in field_lookup", file=sys.stderr)
            sys.exit(1)
        subject_fid = fid_row[0]
        rows = conn.execute("""
            SELECT v.notation, COUNT(DISTINCT m.artwork_id) as cnt
            FROM mappings m
            JOIN vocabulary v ON v.vocab_int_id = m.vocab_rowid
            WHERE m.field_id = ?
              AND v.type = 'classification'
              AND v.notation IS NOT NULL AND v.notation != ''
            GROUP BY v.notation
            ORDER BY cnt DESC
        """, (subject_fid,)).fetchall()
    else:
        rows = conn.execute("""
            SELECT v.notation, COUNT(DISTINCT m.object_number) as cnt
            FROM mappings m
            JOIN vocabulary v ON m.vocab_id = v.id
            WHERE m.field = 'subject'
              AND v.type = 'classification'
              AND v.notation IS NOT NULL AND v.notation != ''
            GROUP BY v.notation
            ORDER BY cnt DESC
        """).fetchall()

    conn.close()
    # An empty export would publish a sidecar with zero Rijksmuseum counts.
    if not rows:
        print("Error: no subject classifications found; not writing an empty CSV", file=sys.stderr)
        sys.exit(1)

    os.makedirs(os.path.dirname(output_path) or ".", exist_ok=True)
    with open(output_path, "w", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        writer.writerow(["notation", "count"])
        for notation, count in rows:
            writer.writerow([notation, count])

    as_of_path = as_of_path_for(output_path)
    with open(as_of_path, "w", encoding="utf-8") as f:
        f.write(as_of + "\n")

    total_links = sum(c for _, c in rows)
    print(f"Exported {len(rows)} notation counts ({total_links:,} artwork-notation links) to {output_path}")
    print(f"Source harvested {as_of} (written to {as_of_path})")


def as_of_path_for(csv_path: str) -> str:
    return re.sub(r"\.csv$", "", csv_path) + ".as-of"


def source_date(conn: sqlite3.Connection) -> str:
    """The harvest date of vocabulary.db: harvest_finished_at, or built_at on
    files built before the harvest recorded it. Repairs after the harvest
    leave both alone."""
    info = dict(conn.execute(
        "SELECT key, value FROM version_info WHERE key IN ('harvest_finished_at', 'built_at')"
    ).fetchall())
    value = info.get("harvest_finished_at") or info.get("built_at") or ""
    if not re.match(r"\d{4}-\d{2}-\d{2}", value):
        print(f"Error: vocabulary.db has no usable harvest_finished_at or built_at ({value!r})", file=sys.stderr)
        sys.exit(1)
    return value[:10]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Export Rijksmuseum artwork counts per Iconclass notation")
    parser.add_argument("--vocab-db", default="../rijksmuseum-mcp-plus/data/vocabulary.db",
                        help="Path to vocabulary.db")
    parser.add_argument("--output", default="data/rijksmuseum-counts.csv",
                        help="Output CSV path")
    args = parser.parse_args()

    export_counts(args.vocab_db, args.output)
