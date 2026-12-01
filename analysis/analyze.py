"""Analyze a Compose Trace event log by experimental arm.

Input: the events table as JSON lines (one event per line) or a CSV export from Supabase
(the payload column holds a JSON string). Output: report.md plus arms.png in --out.

    python analysis/analyze.py analysis/sample_events.jsonl --out analysis/report

Outcomes, all at the participant level because participants are the unit of randomization:
  participation   posts per participant, share who posted at all
  adoption        suggestions shown per post, acceptance rate, share of posts with an accepted suggestion
  agency          share of AI-assisted posts the writer kept editing after accepting
  content         post length, and how varied posts are within each arm (TF-IDF cosine distance)
"""
import argparse
import json
from pathlib import Path

import numpy as np
import pandas as pd

ARMS = ["control", "autocomplete", "perspective"]
COLORS = {"control": "#257de0", "autocomplete": "#f47230", "perspective": "#00b894"}  # fixed categorical order
RNG = np.random.default_rng(2027)


# ---------- loading ----------
def load(path):
    p = Path(path)
    if p.suffix == ".csv":
        df = pd.read_csv(p)
        df["payload"] = df["payload"].fillna("{}").map(json.loads)
    else:
        df = pd.read_json(p, lines=True)
    df["client_ts"] = pd.to_datetime(df["client_ts"], utc=True, format="ISO8601")
    return df


def tables(ev):
    enrolled = ev[ev.event_type == "enrolled"].drop_duplicates("participant_id")
    parts = enrolled[["participant_id", "condition", "client_ts"]].rename(columns={"client_ts": "enrolled_at"})
    parts["baseline_rate"] = enrolled["payload"].map(lambda p: p.get("baseline_rate")).values
    withdrawn = set(ev.loc[ev.event_type == "withdrawn", "participant_id"])
    parts = parts[~parts.participant_id.isin(withdrawn)]

    sub = ev[ev.event_type == "submit"].copy()
    pay = pd.json_normalize(sub["payload"].tolist()).set_index(sub.index)
    sub = pd.concat([sub.drop(columns="payload"), pay], axis=1)
    sub = sub[sub.participant_id.isin(parts.participant_id)]
    sub["assisted"] = sub["suggestions_accepted"].fillna(0) > 0
    sub["edited_after_accept"] = sub["chars_added_after_last_accept"].fillna(0) > 0
    sub["edited_assisted"] = sub["assisted"] & sub["edited_after_accept"]
    return parts, sub, withdrawn


# ---------- data quality ----------
def quality(ev, parts, withdrawn):
    out = []
    counts = parts.condition.value_counts().reindex(ARMS, fill_value=0)
    expected = len(parts) / len(ARMS)
    chi2 = float(((counts - expected) ** 2 / expected).sum())
    out.append(f"Arm balance: {', '.join(f'{a} {n}' for a, n in counts.items())} (chi-square {chi2:.2f} on 2 df; above 5.99 would suggest broken randomization)")
    s = ev[ev.session_id.notna()].groupby("session_id").seq.agg(["count", "max"])
    gaps = int((s["count"] != s["max"]).sum())
    out.append(f"Writing sessions with missing events: {gaps} of {len(s)}")
    started = set(ev.loc[ev.event_type == "compose_start", "session_id"])
    orphan = int((~ev.loc[ev.event_type == "submit", "session_id"].isin(started)).sum())
    out.append(f"Submits without a compose_start: {orphan}")
    leaked = ev[(ev.condition == "control") & ev.event_type.isin(["suggestion_shown", "suggestion_accepted"])]
    out.append(f"Suggestions logged in the control arm (should be 0): {len(leaked)}")
    out.append(f"Participants who withdrew (excluded): {len(withdrawn)}")
    return out


# ---------- estimates ----------
def boot_mean(x, n=2000):
    x = np.asarray(x, dtype=float)
    x = x[~np.isnan(x)]
    if len(x) == 0:
        return np.nan, np.nan, np.nan
    draws = RNG.choice(x, size=(n, len(x)), replace=True).mean(axis=1)
    return x.mean(), *np.percentile(draws, [2.5, 97.5])


def boot_diff(a, b, n=2000):
    a, b = np.asarray(a, float), np.asarray(b, float)
    a, b = a[~np.isnan(a)], b[~np.isnan(b)]
    if len(a) == 0 or len(b) == 0:
        return np.nan, np.nan, np.nan
    da = RNG.choice(a, size=(n, len(a))).mean(axis=1)
    db = RNG.choice(b, size=(n, len(b))).mean(axis=1)
    return a.mean() - b.mean(), *np.percentile(da - db, [2.5, 97.5])


def per_participant(parts, sub):
    g = sub.groupby("participant_id")
    pp = parts.set_index("participant_id").join(pd.DataFrame({
        "posts": g.size(),
        "mean_length": g["final_length"].mean(),
        "shown": g["suggestions_shown"].sum(),
        "accepted": g["suggestions_accepted"].sum(),
        "assisted_posts": g["assisted"].sum(),
        "edited_assisted": g["edited_assisted"].sum(),
        "median_seconds": g["duration_ms"].median() / 1000,
    }))
    pp["posts"] = pp["posts"].fillna(0)
    pp["posted"] = (pp["posts"] > 0).astype(float)
    pp["accept_rate"] = pp["accepted"] / pp["shown"].where(pp["shown"] > 0)
    pp["assisted_share"] = pp["assisted_posts"] / pp["posts"].where(pp["posts"] > 0)
    pp["edit_after_accept_share"] = pp["edited_assisted"] / pp["assisted_posts"].where(pp["assisted_posts"] > 0)
    pp["shown_per_post"] = pp["shown"] / pp["posts"].where(pp["posts"] > 0)
    return pp.reset_index()


def text_diversity(sub, max_posts=400):
    """Mean pairwise cosine distance between posts in each arm, on TF-IDF vectors.
    A stand-in for sentence embeddings: higher means more varied posts."""
    from sklearn.feature_extraction.text import TfidfVectorizer
    from sklearn.metrics.pairwise import cosine_similarity
    if "text" not in sub or sub["text"].isna().all():
        return {}
    vec = TfidfVectorizer(ngram_range=(1, 2), min_df=1, stop_words="english").fit(sub["text"].fillna(""))
    out = {}
    for arm in ARMS:
        t = sub.loc[sub.condition == arm, "text"].dropna()
        if len(t) < 3:
            continue
        t = t.sample(min(len(t), max_posts), random_state=0)
        sim = cosine_similarity(vec.transform(t))
        iu = np.triu_indices_from(sim, k=1)
        out[arm] = float(1 - sim[iu].mean())
    return out


def fmt(m, lo, hi, pct=False, d=2):
    if np.isnan(m):
        return "n/a"
    f = (lambda v: f"{100 * v:.0f}%") if pct else (lambda v: f"{v:.{d}f}")
    return f"{f(m)} [{f(lo)}, {f(hi)}]"


def figure(pp, path):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    plt.rcParams.update({"font.size": 10, "axes.spines.top": False, "axes.spines.right": False,
                         "axes.edgecolor": "#666666", "axes.labelcolor": "#191919", "xtick.color": "#666666", "ytick.color": "#191919"})
    fig, axes = plt.subplots(1, 2, figsize=(9, 3.2), dpi=200)
    panels = [("posts", "Posts per participant", ARMS, False), ("accept_rate", "Suggestions accepted", ARMS[1:], True)]
    for ax, (col, title, arms, pct) in zip(axes, panels):
        for i, arm in enumerate(arms):
            m, lo, hi = boot_mean(pp.loc[pp.condition == arm, col])
            ax.plot([lo, hi], [i, i], color=COLORS[arm], lw=2, solid_capstyle="round")
            ax.plot([m], [i], "o", ms=8, color=COLORS[arm], mec="white", mew=2)
            ax.annotate(f"{100 * m:.0f}%" if pct else f"{m:.2f}", (hi, i), xytext=(6, 0), textcoords="offset points", va="center", color="#191919")
        ax.set_yticks(range(len(arms)), arms)
        ax.set_ylim(-0.6, len(arms) - 0.4)
        ax.invert_yaxis()
        ax.set_title(title, loc="left", fontsize=11, color="#191919")
        ax.grid(axis="x", color="#efefef", lw=0.8)
        ax.set_axisbelow(True)
        if pct:
            ax.xaxis.set_major_formatter(matplotlib.ticker.PercentFormatter(1.0, decimals=0))
        lo_all = ax.get_xlim()[0]
        ax.set_xlim(0 if pct or lo_all > 0 else lo_all, ax.get_xlim()[1] * 1.12)
    fig.text(0.01, 0.01, "Dots are means across participants; lines are 95% bootstrap intervals.", fontsize=8, color="#666666")
    fig.tight_layout(rect=(0, 0.04, 1, 1))
    fig.savefig(path)
    plt.close(fig)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("events")
    ap.add_argument("--out", default="analysis/report")
    ap.add_argument("--note", default="", help="a line printed under the title, e.g. that the data is simulated")
    a = ap.parse_args()
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)

    ev = load(a.events)
    parts, sub, withdrawn = tables(ev)
    if parts.empty or sub.empty:
        print(f"{len(parts)} active participants and {len(sub)} submitted posts after exclusions; nothing to analyze yet.")
        for q in quality(ev, parts, withdrawn):
            print("-", q)
        return
    pp = per_participant(parts, sub)

    L = [f"# Compose Trace analysis", "", f"Source: `{a.events}` · {len(ev):,} events · {len(parts)} participants · {len(sub):,} submitted posts", ""] + ([f"> {a.note}", ""] if a.note else [])
    L += ["## Data quality", ""] + [f"- {q}" for q in quality(ev, parts, withdrawn)] + [""]

    L += ["## Outcomes by arm", "", "Means across participants with 95% bootstrap intervals.", "",
          "| Arm | Participants | Posts per participant | Posted at least once | Post length (chars) | Suggestions per post | Acceptance rate | Posts with an accepted suggestion | Kept editing after accepting |",
          "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"]
    for arm in ARMS:
        d = pp[pp.condition == arm]
        row = [arm, str(len(d)), fmt(*boot_mean(d.posts)), fmt(*boot_mean(d.posted), pct=True), fmt(*boot_mean(d.mean_length), d=0)]
        if arm == "control":
            row += ["none", "n/a", "n/a", "n/a"]
        else:
            row += [fmt(*boot_mean(d.shown_per_post)), fmt(*boot_mean(d.accept_rate), pct=True),
                    fmt(*boot_mean(d.assisted_share), pct=True), fmt(*boot_mean(d.edit_after_accept_share), pct=True)]
        L.append("| " + " | ".join(row) + " |")
    L.append("")

    L += ["## Effects compared with control", "", "| Arm | Extra posts per participant | Change in post length (chars) |", "| --- | ---: | ---: |"]
    c = pp[pp.condition == "control"]
    for arm in ARMS[1:]:
        d = pp[pp.condition == arm]
        L.append(f"| {arm} | {fmt(*boot_diff(d.posts, c.posts))} | {fmt(*boot_diff(d.mean_length, c.mean_length), d=1)} |")
    L.append("")

    if pp.baseline_rate.notna().any():
        cut = pp.baseline_rate.quantile(1 / 3)
        L += ["## Does assistance help quieter users more?", "",
              f"Quieter users are the bottom third by baseline posting rate (at or below {cut:.2f} posts a day before the study).", "",
              "| Arm | Extra posts, quieter users | Extra posts, everyone else |", "| --- | ---: | ---: |"]
        q = pp.baseline_rate <= cut
        for arm in ARMS[1:]:
            L.append(f"| {arm} | {fmt(*boot_diff(pp.posts[q & (pp.condition == arm)], pp.posts[q & (pp.condition == 'control')]))} | "
                     f"{fmt(*boot_diff(pp.posts[~q & (pp.condition == arm)], pp.posts[~q & (pp.condition == 'control')]))} |")
        L.append("")

    div = text_diversity(sub)
    if div:
        L += ["## How varied are the posts?", "", "Mean pairwise cosine distance between posts within each arm, on TF-IDF vectors (higher is more varied). Sentence embeddings would replace TF-IDF for the paper.", "",
              "| Arm | Diversity |", "| --- | ---: |"] + [f"| {k} | {v:.3f} |" for k, v in div.items()] + [""]

    figure(pp, out / "arms.png")
    L += ["![Posts per participant and acceptance rate by arm](arms.png)", ""]
    (out / "report.md").write_text("\n".join(L))
    pp.to_csv(out / "participants.csv", index=False)
    print("\n".join(L))


if __name__ == "__main__":
    main()
