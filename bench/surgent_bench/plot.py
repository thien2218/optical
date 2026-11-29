"""Charts of context growth over a session for each agent."""

from __future__ import annotations

from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.patheffects as effects  # noqa: E402
import matplotlib.pyplot as plt  # noqa: E402
import pandas as pd  # noqa: E402
from matplotlib.ticker import FuncFormatter  # noqa: E402

from surgent_bench.collect import shared_trials  # noqa: E402

# Validated categorical slots 1-3 (all-pairs CVD safe); color follows the agent.
HARNESS_COLORS = {"surgent": "#2a78d6", "codex": "#eb6834", "opencode": "#1baf7a"}
ORDER = ["surgent", "codex", "opencode"]
FIGURE_SIZE = (9, 5.4)
LABEL_GAP = 0.05
SURFACE = "#fcfcfb"
TEXT_PRIMARY = "#0b0b0b"
TEXT_SECONDARY = "#52514e"
AXIS = "#c3c2b7"
GRID = "#e6e5e1"
SUITE_NAMES = {"deepswe": "DeepSWE", "terminal-bench": "Terminal-Bench"}
TRIAL_KEY = ["job", "trial"]
STATS = {"p50": 0.5, "p75": 0.75, "p90": 0.9}


def _tokens(value: float, _position: int | None = None) -> str:
    return f"{value / 1000:.0f}k" if value else "0"


def trial_curves(calls: pd.DataFrame, shared: pd.DataFrame) -> pd.DataFrame:
    main = calls[calls["is_main"].astype(str) == "True"]
    curves = main[[*TRIAL_KEY, "turn", "prompt_tokens"]].merge(shared[[*TRIAL_KEY, "harness"]], on=TRIAL_KEY)
    return curves.rename(columns={"prompt_tokens": "context"}).sort_values([*TRIAL_KEY, "turn"])


def stat_curves(curves: pd.DataFrame) -> pd.DataFrame:
    frames = []
    for agent, group in curves.groupby("harness"):
        table = group.pivot(index="turn", columns=TRIAL_KEY, values="context").sort_index().ffill()
        frame = pd.DataFrame(
            {f"context_{stat}": table.quantile(share, axis=1) for stat, share in STATS.items()}
        ).reset_index()
        frame.insert(0, "harness", agent)
        frames.append(frame)
    return pd.concat(frames, ignore_index=True)


def stat_lengths(curves: pd.DataFrame) -> pd.DataFrame:
    lengths = curves.groupby(["harness", *TRIAL_KEY])["turn"].max().groupby("harness")
    return pd.DataFrame(
        {stat: lengths.quantile(share, interpolation="lower") for stat, share in STATS.items()}
    )


def _scope(shared: pd.DataFrame) -> str:
    tasks = shared.groupby("suite")["job"].nunique()
    suites = " + ".join(f"{count} {SUITE_NAMES.get(suite, suite)}" for suite, count in tasks.items())
    models = ", ".join(sorted({str(model).split("/")[-1] for model in shared["model"].dropna()}))
    efforts = ", ".join(sorted(shared["effort"].dropna().astype(str).unique()))
    return f"{suites} tasks · {models} ({efforts}) · tokens in the main agent's context at each turn"


def _label_heights(ends: pd.Series, gap: float) -> pd.Series:
    heights = ends.sort_values()
    for position in range(1, len(heights)):
        heights.iloc[position] = max(heights.iloc[position], heights.iloc[position - 1] + gap)
    return heights


def plot_stat(
    curves: pd.DataFrame,
    lengths: pd.Series,
    stat: str,
    agents: list[str],
    subtitle: str,
    out_path: Path,
) -> None:
    column = f"context_{stat}"
    colors = {agent: HARNESS_COLORS[agent] for agent in agents}
    drawn = curves[curves["turn"] <= curves["harness"].map(lengths)]
    figure, axes = plt.subplots(figsize=FIGURE_SIZE)
    figure.patch.set_facecolor(SURFACE)
    for agent in reversed(agents):
        curve = drawn[drawn["harness"] == agent]
        leads = colors[agent] == HARNESS_COLORS["surgent"]
        axes.plot(
            curve["turn"],
            curve[column],
            color=colors[agent],
            linewidth=3 if leads else 2,
            solid_capstyle="round",
            path_effects=[effects.withStroke(linewidth=5 if leads else 4, foreground=SURFACE)],
            zorder=4 if leads else 3,
        )
    ends = drawn.groupby("harness").tail(1).set_index("harness")
    axes.scatter(
        ends["turn"],
        ends[column],
        s=55,
        color=[colors[agent] for agent in ends.index],
        edgecolors=SURFACE,
        linewidths=2,
        zorder=5,
    )
    top = drawn[column].max()
    right = ends["turn"].max() + 1
    for agent, height in _label_heights(ends[column], top * LABEL_GAP).items():
        end = ends.loc[agent]
        axes.annotate(
            f"{agent}  {_tokens(end[column])}",
            (end["turn"], end[column]),
            xytext=(right + 0.5, height),
            va="center",
            color=TEXT_PRIMARY,
            fontsize=10,
            fontweight="bold" if colors[agent] == HARNESS_COLORS["surgent"] else "normal",
            arrowprops={"arrowstyle": "-", "color": AXIS, "linewidth": 1, "shrinkA": 2, "shrinkB": 7},
            annotation_clip=False,
            zorder=1,
        )
    axes.set_xlim(0, right)
    axes.set_ylim(0, top * 1.05)
    axes.set_facecolor(SURFACE)
    axes.yaxis.set_major_formatter(FuncFormatter(_tokens))
    axes.grid(axis="y", color=GRID, linewidth=1)
    axes.set_axisbelow(True)
    axes.set_xlabel("Turn", color=TEXT_SECONDARY, fontsize=9)
    axes.tick_params(axis="both", length=0, labelsize=9, colors=TEXT_SECONDARY)
    for side in ("top", "right"):
        axes.spines[side].set_visible(False)
    for side in ("bottom", "left"):
        axes.spines[side].set_color(AXIS)
    figure.suptitle(
        f"Context growth over session length ({stat})",
        x=0.02,
        y=0.97,
        ha="left",
        fontsize=12,
        fontweight="bold",
        color=TEXT_PRIMARY,
    )
    figure.text(0.02, 0.895, subtitle, color=TEXT_SECONDARY, fontsize=9)
    figure.tight_layout(rect=(0, 0.02, 0.98, 0.88))
    figure.savefig(out_path, facecolor=SURFACE)
    plt.close(figure)


def _read(path: Path) -> pd.DataFrame:
    try:
        return pd.read_csv(path)
    except (FileNotFoundError, pd.errors.EmptyDataError):
        return pd.DataFrame()


def plot_all(results_dir: Path) -> list[Path]:
    trials = _read(results_dir / "trials.csv")
    calls = _read(results_dir / "calls.csv")
    if trials.empty or calls.empty:
        return []
    shared = shared_trials(trials)
    if shared.empty or "surgent" not in set(shared["harness"]) or shared["harness"].nunique() < 2:
        return []
    curves = trial_curves(calls, shared)
    if curves.empty:
        return []
    values = stat_curves(curves)
    lengths = stat_lengths(curves)
    present = set(values["harness"])
    agents = [agent for agent in ORDER if agent in present]
    scope = _scope(shared)
    paths = []
    for stat in STATS:
        path = results_dir / f"session-{stat}.svg"
        plot_stat(values, lengths[stat], stat, agents, scope, path)
        paths.append(path)
    return paths
