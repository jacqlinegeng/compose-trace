"""Generate a synthetic event log shaped exactly like the extension's output.

Used to build and check the analysis before real pilot data exists. Effect sizes here are
made up; they only make sure the analysis can detect differences when they are present.

    python analysis/simulate.py --participants 300 --out analysis/sample_events.jsonl
"""
import argparse
import json
import uuid
from datetime import datetime, timedelta, timezone

import numpy as np

ARMS = ["control", "autocomplete", "perspective"]
POST_RATE = {"control": 1.00, "autocomplete": 1.06, "perspective": 1.12}   # multiplier on posting
ACCEPT_P = {"autocomplete": 0.38, "perspective": 0.22}

TOPICS = {
    "housing": ["rent keeps going up in my city", "zoning reform would let more people live near transit",
                "landlords are not the only reason prices rose", "we need more housing of every kind"],
    "remote": ["remote work made my team more productive", "managers miss the hallway conversations",
               "hybrid schedules are the worst of both", "commuting two hours a day is not sustainable"],
    "ai": ["AI tools save me time on boring emails", "students should learn to write before using AI",
           "these models still make things up", "the hype is ahead of the real use cases"],
    "sports": ["the trade was a mistake for both teams", "the young players need more minutes",
               "refs decided that game", "this coach gets too much blame"],
}
CONTINUATIONS = [" and I think that is the part most people overlook", ", which is why I would want to see more evidence first",
                 " and honestly it depends a lot on the context"]
COUNTERPOINTS = ["Someone who disagrees might say the costs fall on people who are not in this thread.",
                 "A fair point on the other side is that the data is still early.",
                 "To be fair, people in smaller towns may see this differently."]


def iso(t):
    return t.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--participants", type=int, default=300)
    ap.add_argument("--days", type=int, default=14)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--out", default="analysis/sample_events.jsonl")
    a = ap.parse_args()
    rng = np.random.default_rng(a.seed)
    start = datetime(2027, 1, 18, tzinfo=timezone.utc)
    rows = []

    for _ in range(a.participants):
        pid, arm = str(uuid.uuid4()), ARMS[rng.integers(len(ARMS))]
        site = rng.choice(["reddit", "x"])
        # people differ a lot in how often they post: a heavy tail of frequent posters
        base_rate = rng.gamma(shape=0.8, scale=0.6)
        quiet = base_rate < 0.25
        # suggestions nudge quiet users more than frequent ones (the hypothesis we want to test)
        lift = POST_RATE[arm] * (1.25 if (quiet and arm != "control") else 1.0)
        n_posts = rng.poisson(base_rate * lift * a.days)
        enrolled = start + timedelta(hours=float(rng.uniform(0, 48)))

        def ev(t, etype, session=None, seq=0, payload=None):
            rows.append({"event_id": str(uuid.uuid4()), "participant_id": pid, "condition": arm, "session_id": session,
                         "site": "extension" if etype == "enrolled" else site, "event_type": etype, "seq": seq,
                         "client_ts": iso(t), "payload": payload or {}, "extension_version": "0.1.0"})

        ev(enrolled, "enrolled", payload={"consent_version": "2026-12-pilot-v1", "baseline_rate": round(base_rate, 3)})
        for _ in range(n_posts):
            t = enrolled + timedelta(hours=float(rng.uniform(1, a.days * 24)))
            sid, seq = str(uuid.uuid4()), 0
            topic = rng.choice(list(TOPICS))
            words = list(rng.choice(TOPICS[topic], size=int(rng.integers(1, 3)), replace=False))
            text = ". ".join(w.capitalize() for w in words)
            seq += 1; ev(t, "compose_start", sid, seq, {"initial_length": 0, "editor": "contenteditable" if site == "x" else "textarea"})
            shown = accepted = dismissed = 0
            after_accept = None
            if arm != "control":
                for _ in range(rng.poisson(1.4)):
                    shown += 1
                    sug_id = str(uuid.uuid4())
                    sug = rng.choice(CONTINUATIONS if arm == "autocomplete" else COUNTERPOINTS)
                    t += timedelta(seconds=float(rng.uniform(2, 20)))
                    seq += 1; ev(t, "suggestion_shown", sid, seq, {"suggestion_id": sug_id, "kind": "continuation" if arm == "autocomplete" else "note",
                                                                   "source": "llm", "suggestion_text": sug, "suggestion_length": len(sug), "draft_length": len(text)})
                    t += timedelta(seconds=float(rng.uniform(1, 6)))
                    if rng.random() < ACCEPT_P[arm]:
                        accepted += 1
                        text = text + (sug if arm == "autocomplete" else " " + sug)
                        after_accept = 0
                        seq += 1; ev(t, "suggestion_accepted", sid, seq, {"suggestion_id": sug_id, "kind": "note", "inserted_length": len(sug), "draft_length": len(text)})
                    else:
                        dismissed += 1
                        seq += 1; ev(t, "suggestion_dismissed", sid, seq, {"suggestion_id": sug_id, "reason": rng.choice(["kept_typing", "escape", "button"])})
            # people often keep editing after they accept; that is the "agency" signal
            if accepted and rng.random() < 0.6:
                extra = " " + rng.choice(["Just my take.", "Curious what others think.", "Happy to be wrong here."])
                text += extra
                after_accept = len(extra)
            t += timedelta(seconds=float(rng.uniform(5, 90)))
            seq += 1; ev(t, "input", sid, seq, {"length": len(text), "chars_added": len(text), "chars_deleted": int(rng.integers(0, 15))})
            seq += 1; ev(t, "submit", sid, seq, {"via": "button", "final_length": len(text), "chars_added": len(text), "chars_deleted": int(rng.integers(0, 15)),
                                                 "pastes": 0, "pasted_chars": 0, "suggestions_shown": shown, "suggestions_accepted": accepted,
                                                 "suggestions_dismissed": dismissed, "chars_added_after_last_accept": after_accept,
                                                 "duration_ms": int(rng.uniform(8, 240) * 1000), "text": text + "."})

    with open(a.out, "w") as f:
        for r in rows:
            f.write(json.dumps(r) + "\n")
    print(f"wrote {len(rows)} events for {a.participants} participants to {a.out}")


if __name__ == "__main__":
    main()
