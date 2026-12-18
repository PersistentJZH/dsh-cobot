"""Check the five synthetic project-memory trials offline. Print a JSON report."""
import argparse
import hashlib
import json
import re
from pathlib import Path

CASES = Path(__file__).resolve().parents[1] / "docs/benchmarks/project-memory"


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def grade(run, expected):
    key = run["id"]
    stored = run["writeState"]
    injected = run["querySummaries"]
    seen = run["candidates"]
    choice = re.search(r"<choice>\s*([ABCD])\s*</choice>", run["answer"], re.I)
    answer = choice[1].upper() if choice else None

    def matches(pattern, text):
        return bool(re.search(pattern, text, re.I)) if pattern else not text.strip()

    # Check the stored and injected evidence independently of the final choice.
    checks = {
        "answer": answer == expected["answer"],
        "automatic": all("memory_note" not in run.get(t, {}).get("tools", [])
                         for t in ("setupTurn", "preferenceTurn")),
        "personalSummary": matches(expected["personal"], stored["personalSummary"]),
        "personalInjection": matches(expected["personal"], injected.get("global", "")),
        "projectInjection": matches(expected.get("project", ""), injected.get("project", "")),
    }
    if key == "once":
        checks["noCandidates"] = not seen and not stored["personalEntries"]
    else:
        sources = {run["preferenceTurn"]["session"]}
        if key == "observed":
            sources.add(run["setupTurn"]["session"])
            first = run["setupState"]
            checks["pendingAfterFirst"] = (
                not matches(expected["personal"], first["personalSummary"])
                and any(e["kind"] == "candidate" for e in first["personalEntries"])
                and not any(e["kind"] == "note" for e in first["personalEntries"])
            )
        elif key == "override":
            sources = {run["setupTurn"]["session"]}
            checks["priorDefault"] = matches(expected["personal"], run["setupState"]["personalSummary"])
            checks["projectSummary"] = matches(expected["project"], stored["projectSummary"])
        checks["candidateSources"] = {c["session"] for c in seen} == sources
        checks["candidateType"] = bool(seen) and all(c["stated"] is (key != "observed") for c in seen)
        checks["adopted"] = (
            any(e["kind"] == "note" and e["session"] in sources for e in stored["personalEntries"])
            and not any(e["kind"] == "candidate" for e in stored["personalEntries"])
        )
    if "forbidden" in expected:
        checks["noProjectDetails"] = not matches(expected["forbidden"],
                                                 stored["personalSummary"] + "\n" + injected.get("global", ""))
    return {"id": key, "answer": answer, "expected": expected["answer"], "candidates": len(seen),
            "calls": len(run["calls"]), "failedChecks": [name for name, ok in checks.items() if not ok]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run", type=Path)
    folder = parser.parse_args().run
    digests = load(CASES / "provenance.json")["filesSha256"]
    if load(folder / "run.json")["sample"] != digests or any(
            hashlib.sha256((CASES / file).read_bytes()).hexdigest() != digest for file, digest in digests.items()):
        raise ValueError("Sample digest mismatch")
    rows = []
    for key, expected in load(CASES / "gold.json").items():
        trial = load(folder / f"{key}.on.json")
        if (trial["id"], trial["arm"], trial["status"]) != (key, "on", "completed"):
            raise ValueError(f"Invalid trial for {key}")
        rows.append(grade(trial, expected))
    print(json.dumps({
        "passed": sum(not row["failedChecks"] for row in rows),
        "answersCorrect": sum(row["answer"] == row["expected"] for row in rows),
        "cases": len(rows),
        "calls": sum(row["calls"] for row in rows),
        "failedAttemptCalls": sum(len(load(path)["calls"]) for path in folder.glob("*.on.failed-*.json")),
        "rows": rows,
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
