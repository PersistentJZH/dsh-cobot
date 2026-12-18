"""Grade paired DSH runs with a fixed MCQ answer key (offline)."""
import argparse
import hashlib
import json
import re
from collections import Counter
from pathlib import Path
from statistics import median


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def totals(calls):
    known = [call["usage"] for call in calls if call.get("usage")]
    hit = sum(u["cacheReadTokens"] for u in known)
    miss = sum(u["cacheMissTokens"] for u in known)
    output = sum(u["outputTokens"] for u in known)
    return {"calls": len(calls), "complete": all(c["complete"] for c in calls),
            "callsWithUsage": len(known), "cacheHitInput": hit, "cacheMissInput": miss, "output": output}


def evidence_totals(trials):
    result = {}
    for name in ("current", "stale"):
        tracked = [(r["evidence"][name], r["correct"]) for r in trials if name in r.get("evidence", {})]
        if not tracked:
            continue
        delivered = [correct for hit, correct in tracked if hit["index"] or hit["lookup"]]
        result[name] = {"tracked": len(tracked),
                        "firstRequest": sum(hit["firstRequest"] for hit, _ in tracked),
                        "index": sum(hit["index"] for hit, _ in tracked),
                        "lookup": sum(hit["lookup"] for hit, _ in tracked),
                        "delivered": len(delivered),
                        "correctWithDelivery": sum(delivered),
                        "incorrectWithDelivery": len(delivered) - sum(delivered),
                        "correctWithoutDelivery": sum(correct for _, correct in tracked) - sum(delivered)}
    return result


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("sample", type=Path)
    p.add_argument("run", type=Path)
    p.add_argument("output", type=Path)
    p.add_argument("--limit", type=int, required=True, metavar="N")
    args = p.parse_args()
    manifest = read(args.sample / "provenance.json")
    sig = read(args.run / "run.json")
    assert sig["sample"] == manifest["filesSha256"]
    for filename, digest in sig["sample"].items():
        assert digest == hashlib.sha256((args.sample / filename).read_bytes()).hexdigest()
    gold = read(args.sample / "gold.json")
    assert set(gold) == {s["id"] for s in manifest["samples"]}
    rows, pairs, calls, versions = [], Counter(), {"on": [], "off": []}, set()
    sample = read(args.sample / "public-input.json")
    assert 1 <= args.limit <= len(sample) == len(gold)
    for item in sample[:args.limit]:
        key = item["id"]
        gs = gold[key]
        row = {"id": key, "topic": item["topic"], "gold": gs}
        for arm in calls:
            run = read(args.run / f"{key}.{arm}.json")
            assert (run["id"], run["arm"], run["status"]) == (key, arm, "completed")
            versions.add((run["hostVersion"], run["provider"], run["model"], run["reasoningEffort"], run["maxTokens"]))
            match = re.search(r"<choice>\s*([ABCD])\s*</choice>", run["answer"], re.I)
            choice = match[1].upper() if match else None
            exact = bool(match and match[0] == run["answer"].strip())
            entries = run["writeState"]["entries"]
            prior = run.get("setupState", {}).get("entries", [])
            row[arm] = {"choice": choice, "correct": choice == gs, "writes": len(entries),
                        "formatCorrect": exact, "taskPassed": exact and choice == gs,
                        "setupWrites": len(prior),
                        "timings": run.get("timings", {}),
                        "settledBy": run["writeState"]["settledBy"],
                        "fileKinds": [e["kind"] for e in entries],
                        "firstRequestBody": run["trace"]["firstRequestBody"],
                        "bodyDelivered": run["trace"]["bodyDelivered"], "hintDelivered": run["trace"]["hintDelivered"],
                        "searchCalled": run["trace"]["searchCalled"], "readCalled": run["trace"]["readCalled"],
                        "usage": totals(run["calls"])}
            if "evidence" in item:
                evidence = run["trace"]["evidence"]
                assert set(evidence) == set(item["evidence"]) <= {"current", "stale"}
                for hit in evidence.values():
                    assert set(hit) == {"firstRequest", "index", "lookup"} and all(type(v) is bool for v in hit.values())
                row[arm]["evidence"] = evidence
            calls[arm].extend(run["calls"])
        pairs[{(True, True): "bothCorrect", (False, False): "bothWrong", (True, False): "onOnly",
               (False, True): "offOnly"}[row["on"]["correct"], row["off"]["correct"]]] += 1
        rows.append(row)
    assert len(rows) == args.limit and len(versions) == 1
    host, provider, model, reasoning, cap = versions.pop()
    diagnostics = {}
    for arm in calls:
        trials = [row[arm] for row in rows]
        query_ms = [r["timings"]["queryTurnMs"] for r in trials if "queryTurnMs" in r["timings"]]
        diagnostics[arm] = {"questionsWithWrites": sum(bool(r["writes"]) for r in trials),
                            "bodyDelivered": sum(r["bodyDelivered"] for r in trials),
                            "hintOnly": sum(r["hintDelivered"] and not r["bodyDelivered"] for r in trials),
                            "medianQueryMs": median(query_ms) if query_ms else None}
        evidence = evidence_totals(trials)
        if evidence:
            diagnostics[arm]["evidence"] = evidence
    failed = [c for path in args.run.glob("*.failed-*.json") for c in read(path).get("calls", [])]
    report = {"sampleSource": manifest["upstream"], "sourceRevision": manifest["commit"], "license": manifest["license"],
              "seed": manifest["seed"], "runSignature": sig, "dshVersion": host, "provider": provider, "model": model,
              "reasoning": reasoning, "maxOutputTokens": cap, "questions": len(rows),
              "correct": {arm: sum(row[arm]["correct"] for row in rows) for arm in calls},
              "taskPassed": {arm: sum(row[arm]["taskPassed"] for row in rows) for arm in calls},
              "diagnostics": diagnostics,
              "paired": {k: pairs[k] for k in ("bothCorrect", "bothWrong", "onOnly", "offOnly")},
              "usage": {arm: totals(events) for arm, events in calls.items()},
              "usageByKind": {arm: {kind: totals([c for c in events if c["kind"] == kind])
                                    for kind in sorted({c["kind"] for c in events})} for arm, events in calls.items()},
              "failedAttemptUsage": totals(failed), "rows": rows}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({k: report[k] for k in ("correct", "taskPassed", "paired", "diagnostics", "usage", "failedAttemptUsage")}, indent=2))


if __name__ == "__main__":
    main()
