#!/usr/bin/env python3
"""The numbers the website is allowed to print, and where each one came from.

The site has no code path that renders a hand-typed figure. Every number on
every page arrives through this script, which is why it exists: two figures
were hand-copied out of README.md while the website was being designed and
both were already stale.

    python3 bench/site_facts.py            # the record, as JSON
    python3 bench/site_facts.py --check    # fail if any pattern stopped matching

There are TWO CLASSES OF NUMBER and the site is required to render them
differently, because they are not the same kind of claim.

STRUCTURAL. Line counts, target counts, sample counts. Measured from the tree,
exact, identical on every machine. Most come from `doc_numbers.py`'s
`measured()`, the same function that already gates README.md in CI, so the page
and the gate cannot disagree. The rest are counted here, by `project()` and
`bench_modules()`, for figures the site prints and the compiler's own docs do
not state as a number - and each one is counted from the tree and checked
against whatever else in the repository states it. A structural number can be
stated flatly.

RECORDED. Seconds, bytes, milliseconds. These are a machine, not a language,
and the repository is scrupulous about saying so: BENCHMARKS.md names the
exact box and publishes other sessions reading 0.16 / 1.29 / 0.19 and
0.22 / 1.81 / 0.27 where the table's read 0.13 / 1.17 / 0.16. So a recorded
number is never emitted on its own. It is emitted as a group carrying the
machine that produced it, the command that prints it, and every session
BENCHMARKS.md publishes, so the site can draw the spread and lead with the
ratio. The ratio is the claim. The second is a circumstance.

README.md and BENCHMARKS.md are the source for the recorded class because
that is where this project publishes these measurements: the claims a reader
meets first in README.md, and since 0.20.1 the build, run-time and server
tables behind them in BENCHMARKS.md. Each pattern below names the file it
reads. Parsing them means the site restates the repository rather than
remembering it. When a pattern stops matching, that is a failure and not a
default: a sentence this was written to cover was reworded or moved, so the
site would be quoting something nobody is maintaining. Same rule
`doc_numbers.py` already applies to itself.
"""

from __future__ import annotations

import json
import pathlib
import os
import re
import subprocess
import sys

# The iyi repository the site restates: `IYI_REPO`, or a sibling checkout
# named `iyi` beside this one. The site lived inside that repository until
# 0.11.0 and read it as its parent; it is its own repository now, and the
# tree it measures is the one it is pointed at.
REPO = pathlib.Path(
    os.environ.get("IYI_REPO")
    or pathlib.Path(__file__).resolve().parent.parent.parent / "iyi"
).resolve()
sys.path.insert(0, str(REPO / "bench"))

# `measured()` is the one measurement function; `WORDS` is the repository's own
# spelling of small numbers, borrowed rather than written again so the site
# reads a spelled-out claim with the same table the compiler's gate reads it.
from doc_numbers import WORDS, measured  # noqa: E402


def flat(text: str) -> str:
    """The repository's prose wraps at about 80 columns, so match against one
    long line."""
    return re.sub(r"\s+", " ", text)


def git(*args: str) -> str:
    """Read the repository's own history. A shallow clone is refused rather
    than counted, because a truncated history would print a smaller number
    with the same confidence as a true one."""
    out = subprocess.run(
        ["git", "-C", str(REPO), *args],
        capture_output=True,
        text=True,
        check=False,
    )
    if out.returncode != 0:
        raise SystemExit(
            f"bench/site_facts.py: `git {' '.join(args)}` failed, so a count "
            f"the site prints has no source:\n{out.stderr.strip()}"
        )
    return out.stdout.strip()


def project() -> dict:
    """Counts about the project itself, for the contribution section.

    Every one is read from the tree or from git, so it is structural: the same
    on any full clone. The fork's own work and the history it inherited are
    counted separately and never added together. iyi is a fork of Crystal, so
    one combined contributor count would credit this fork with Crystal's
    community, which is the single claim this site must not make.
    """
    if git("rev-parse", "--is-shallow-repository") != "false":
        raise SystemExit(
            "bench/site_facts.py: this is a shallow clone, so the history "
            "counts would be wrong. Fetch the full history rather than "
            "publishing a truncated number."
        )

    spec = (REPO / "SPEC.md").read_text()
    proposed = re.findall(r"^#+ .*\bPROPOSED\b.*$", spec, re.M)

    # Appendix B is a table of decisions the specification hands to the reader.
    # Its rows are counted, never estimated.
    appendix = spec.split("## Appendix B: Decisions awaiting your call", 1)
    if len(appendix) != 2:
        raise SystemExit(
            "bench/site_facts.py: SPEC.md no longer has the Appendix B "
            "heading the site counts its open decisions from."
        )
    rows = [
        line for line in appendix[1].splitlines() if re.match(r"^\|\s*\d+\s*\|", line)
    ]
    if not rows:
        raise SystemExit(
            "bench/site_facts.py: Appendix B is present but its decision "
            "table has no numbered rows to count."
        )

    return {
        "spec_proposed": len(proposed),
        "spec_awaiting": len(rows),
        "fork_commits": int(
            git(
                "rev-list",
                "--count",
                "HEAD",
                "--",
                "src/iyi",
                "src/compiler/iyi",
                "SPEC.md",
            )
        ),
        "inherited_commits": int(git("rev-list", "--count", "HEAD")),
        "inherited_authors": len(set(git("log", "--format=%aE").splitlines())),
    }


def bench_modules(readme: str, lines: int) -> int:
    """How many modules the edit-loop bench's generated project has.

    THE BUG THIS EXISTS TO PREVENT. The site stated this count twice, by hand,
    and stated it as two different numbers: the why page said the other
    "twenty-nine" modules and the home page said "one of 30 modules", about the
    same project. Neither gate could see it. `no-transcription.mjs` looks for a
    decimal against a time or size unit, and a module count carries neither; a
    spelled-out word is not even a digit.

    `doc_numbers.measured()` counts that project's LINES and not its modules,
    so the count is taken here the way it takes the lines: the generator is
    run and what it wrote is counted. `bench/incremental/generate_project.py`
    is the authority because it is the thing the bench runs, and a module is
    one file under `parts/`, which is how README.md describes the project
    ("30 modules, one file each"). Identical on every machine: the generator
    takes no input but its module count.

    THREE READINGS, ALL IN THE REPOSITORY, and a disagreement is a failure
    here rather than a sentence on a page:

    * the files the generator writes, counted;
    * the lines of those same files, which have to equal the `generated`
      figure `doc_numbers.measured()` reports, or this function is counting a
      different tree from the one the rest of the site prints;
    * README.md's own two statements of the count - the row that introduces
      the project, in digits, and the sentence in R-1's section that names the
      modules a build did not read, in words. The second is the sentence the
      why page restates, so it is the one whose drift would reach a reader.
    """
    import tempfile

    generator = "bench/incremental/generate_project.py"
    with tempfile.TemporaryDirectory() as work:
        run = subprocess.run(
            [sys.executable, generator, work],
            cwd=str(REPO),
            capture_output=True,
            text=True,
            check=False,
        )
        if run.returncode != 0:
            raise SystemExit(
                f"bench/site_facts.py: `{generator}` failed, so the module "
                f"count the site prints has no source:\n{run.stderr.strip()}"
            )
        root = pathlib.Path(work) / "iyi"
        modules = len(sorted((root / "parts").glob("*.iyi")))
        written = sum(len(p.read_text().splitlines()) for p in root.rglob("*.iyi"))

    if modules == 0:
        raise SystemExit(
            f"bench/site_facts.py: `{generator}` wrote no module under "
            f"parts/, so either it stopped writing one file per module or the "
            f"layout moved. The count is not allowed to fall back to a guess."
        )
    if written != lines:
        raise SystemExit(
            f"bench/site_facts.py: the generated project measures {written:,} "
            f"lines here and doc_numbers.measured() reports {lines:,}. One of "
            f"the two readings is of a different tree, so the module count "
            f"beside that line count cannot be trusted."
        )

    text = flat(readme)
    stated = {int(n.replace(",", "")) for n in re.findall(r"\*\*([\d,]+) modules\*\*", text)}
    if not stated:
        raise SystemExit(
            "bench/site_facts.py: README.md no longer states the bench "
            "project's size as '**N modules**', so the counted number has "
            "nothing in the repository to be checked against."
        )
    if stated != {modules}:
        raise SystemExit(
            f"bench/site_facts.py: README.md states "
            f"{', '.join(f'{n:,}' for n in sorted(stated))} modules and "
            f"{generator} writes {modules:,}. Update the sentence, or update "
            f"the generator; the site will not publish either number until "
            f"they agree."
        )

    untouched = re.search(r"the ([\w-]+) modules you did not touch", text)
    if not untouched:
        raise SystemExit(
            "bench/site_facts.py: README.md's R-1 section no longer says how "
            "many modules a build did not touch. The why page restates that "
            "sentence, so the site stops rather than restating a sentence "
            "nobody maintains."
        )
    spelled = WORDS.get(untouched.group(1).lower())
    if spelled != modules - 1:
        raise SystemExit(
            f"bench/site_facts.py: README.md says a build reads the "
            f"{untouched.group(1)!r} modules it did not touch, which is not "
            f"one fewer than the {modules:,} {generator} writes. The why page "
            f"spells that word from this count, so the two have to agree."
        )

    return modules


def context_scope() -> dict:
    """What the context-pack figures were measured on.

    THE BUG THIS EXISTS TO PREVENT. The /agents page set the bench's
    30-module project beside the pack size and the token saving, as the
    project they were measured on. `bench/context_pack.py` measures neither
    there. The pack is measured against the import closure of each sample in
    its `TARGETS`, and the token runs ground one task on one of those samples.
    So the scope is read out of the script that takes the measurement, the way
    the module count is read out of the generator.

    `TARGETS` is a literal, read with `ast` rather than imported, so nothing
    in that script runs here. The token task's sample is the entry
    `rounds_arm` passes to `pack_for`. It has to be exactly one entry, and
    one of the targets, or the two arms are no longer measured on the samples
    the page names.
    """
    import ast

    script = "bench/context_pack.py"
    tree = ast.parse((REPO / script).read_text(encoding="utf-8"))
    targets = None
    tasks: set[str] = set()
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(
            isinstance(name, ast.Name) and name.id == "TARGETS" for name in node.targets
        ):
            targets = ast.literal_eval(node.value)
        if isinstance(node, ast.FunctionDef) and node.name == "rounds_arm":
            tasks |= {
                call.args[0].value
                for call in ast.walk(node)
                if isinstance(call, ast.Call)
                and isinstance(call.func, ast.Name)
                and call.func.id == "pack_for"
                and call.args
                and isinstance(call.args[0], ast.Constant)
            }

    if not isinstance(targets, dict) or not targets:
        raise SystemExit(
            f"bench/site_facts.py: `{script}` no longer declares its samples "
            f"as a literal `TARGETS`, so the site cannot say what the pack "
            f"was measured on."
        )
    if len(tasks) != 1 or not tasks <= targets.keys():
        raise SystemExit(
            f"bench/site_facts.py: `{script}`'s rounds arm grounds "
            f"{sorted(tasks) or 'no literal entry'} with `pack_for`, which is "
            f"not one of its targets. The site names the sample the token "
            f"runs were measured on, so it has to be exactly one of them."
        )

    return {
        "targets": [{"entry": entry, "imports": list(closure)} for entry, closure in targets.items()],
        "task": tasks.pop(),
    }


# The two files the recorded class is published in.
README = "README.md"
BENCHMARKS = "BENCHMARKS.md"

# (key, file, pattern, group names). A miss is an error, never a default.
RECORDED_PATTERNS: list[tuple[str, str, str, tuple[str, ...]]] = [
    ("machine", BENCHMARKS, r"\(([^()]*Ryzen[^()]*)\)", ("name",)),
    (
        "edit_loop",
        BENCHMARKS,
        r"\| \*\*one module's body\*\* \| \*\*([\d.]+)\*\* \| ([\d.]+) \| ([\d.]+) \|",
        ("iyi", "crystal", "go"),
    ),
    (
        "edit_loop_sessions",
        BENCHMARKS,
        r"other sessions on the same box read (\d+\.\d+ / \d+\.\d+ / \d+\.\d+) and\s+"
        r"(\d+\.\d+ / \d+\.\d+ / \d+\.\d+) on the first row",
        ("a", "b"),
    ),
    ("edit_loop_ratio", README, r"costs \*\*([\d.]+)x less\*\*", ("times",)),
    (
        "hello_binary",
        README,
        r"is a (?:\*\*)?([\d,]+) KB(?:\*\*)? binary that starts in (?:\*\*)?([\d.]+) ms",
        ("kb", "ms"),
    ),
    (
        "crystal_binary",
        README,
        r"library is ([\d,]+) KB and ([\d.]+) ms",
        ("kb", "ms"),
    ),
    (
        "full_build",
        BENCHMARKS,
        r"\| generated pair, ([\d,]+) lines \| ([\d.]+) s \| \*\*([\d.]+) s\*\* \|",
        ("lines", "iyi", "go"),
    ),
    (
        "hello_build",
        BENCHMARKS,
        r"\| `hello` \(([\d,]+) lines\) \| \*\*([\d.]+) s\*\* \| ([\d.]+) s \|",
        ("lines", "iyi", "go"),
    ),
    ("front_end", README, r"answers `hello` in \*\*([\d.]+) s\*\*", ("seconds",)),
    (
        "runtime_string",
        BENCHMARKS,
        r"\| string building \| ([\d.]+)x \| \*\*([\d.]+)x\*\* \|",
        ("as_it_runs", "gc_off"),
    ),
    (
        "runtime_hash",
        BENCHMARKS,
        r"\| hash insert and read \| ([\d.]+)x \| ([\d.]+)x \|",
        ("as_it_runs", "gc_off"),
    ),
    (
        "runtime_array",
        BENCHMARKS,
        r"\| array append and read \| ([\d.]+)x \| ([\d.]+)x \|",
        ("as_it_runs", "gc_off"),
    ),
    (
        "runtime_arithmetic",
        BENCHMARKS,
        r"\| arithmetic \| ([\d.]+)x \| ([\d.]+)x \|",
        ("as_it_runs", "gc_off"),
    ),
    (
        "context_pack",
        README,
        r"at \*\*(\d+)–(\d+)%\*\* of the sources' size",
        ("size_low", "size_high"),
    ),
    (
        "context_tokens",
        README,
        r"\*\*(\d+)–(\d+)% fewer prompt tokens\*\*",
        ("low", "high"),
    ),
    # The other half of the same measurement, and the half that does not go
    # iyi's way: the model's rounds to green. README.md publishes it in the
    # same sentence as the token saving, so the site parses it from there and
    # states it beside the saving rather than leaving a reader to assume.
    # README.md no longer counts the runs; it names where they are written
    # up, and the site says that rather than a count nobody maintains.
    (
        "context_runs",
        README,
        r"over the runs written up in ([A-Z_]+\.md §\d+)",
        ("where",),
    ),
    (
        "context_rounds",
        README,
        r"rounds to green tied ([a-z]+) times and lost\s+([a-z]+)\.",
        ("tied", "lost"),
    ),
]

# Which command prints each recorded group, quoted from the repository's own
# attribution of it. The site shows this beside the number.
COMMANDS: dict[str, str] = {
    "edit_loop": "python3 bench/incremental.py",
    "edit_loop_sessions": "python3 bench/incremental.py",
    "edit_loop_ratio": "python3 bench/incremental.py",
    "hello_binary": "python3 bench/machine_probe.py",
    "crystal_binary": "python3 bench/machine_probe.py",
    "full_build": "python3 bench/build_speed.py",
    "hello_build": "python3 bench/build_speed.py",
    "front_end": "python3 bench/build_speed.py",
    "runtime_string": "python3 bench/runtime.py",
    "runtime_hash": "python3 bench/runtime.py",
    "runtime_array": "python3 bench/runtime.py",
    "runtime_arithmetic": "python3 bench/runtime.py",
    "context_pack": "python3 bench/context_pack.py",
    "context_tokens": "python3 bench/context_pack.py",
    "context_runs": "python3 bench/context_pack.py",
    "context_rounds": "python3 bench/context_pack.py",
}

# Binary sizes and start times are quoted against a different machine from the
# edit loop, and README.md says which: "a plain `iyi build`, no flags, on macOS
# arm64 with LLVM 22". Attaching the wrong box to a number would be worse than
# attaching none, so the two are kept apart.
MACHINES: dict[str, str] = {
    "hello_binary": "macOS arm64, LLVM 22",
    "crystal_binary": "macOS arm64, LLVM 22",
}


def recorded() -> tuple[dict, list[str]]:
    texts = {name: flat((REPO / name).read_text()) for name in (README, BENCHMARKS)}
    out: dict = {}
    missing: list[str] = []
    for key, source, pattern, names in RECORDED_PATTERNS:
        m = re.search(pattern, texts[source])
        if not m:
            missing.append(
                f"{key}: /{pattern}/ no longer matches {source}. The sentence "
                f"this quoted was reworded or moved, so the site would be "
                f"publishing a number nobody is maintaining"
            )
            continue
        out[key] = dict(zip(names, m.groups()))
    return out, missing


def sessions(raw: dict) -> list[dict[str, float]]:
    """Every session BENCHMARKS.md publishes for the edit loop, not just the
    best.

    The spread is the point. BENCHMARKS.md prints three readings and says to
    read the columns against each other because they pay the same machine
    together, so the site draws all of them and leads with the ratio they
    agree on.

    BENCHMARKS.md prints a third column, another compiler's, on the same row.
    The site publishes iyi against the compiler it forked and nothing else, so
    that column is parsed, because a drift in the row is still a drift, and
    then dropped.
    """
    # The table's own row is the first reading; the sentence under it gives
    # the other two sessions.
    rows = [{"iyi": float(raw["table"]["iyi"]), "crystal": float(raw["table"]["crystal"])}]
    for slot in ("a", "b"):
        iyi, crystal, _ = (float(v) for v in raw[slot].split(" / "))
        rows.append({"iyi": iyi, "crystal": crystal})
    return rows


def machine(name: str) -> str:
    """The box, without the toolchain of the column the site does not draw."""
    return re.sub(r",\s*Go [\d.]+", "", name)


def build() -> tuple[dict, list[str]]:
    readme = (REPO / README).read_text()
    raw, missing = recorded()
    if missing:
        return {}, missing

    default_machine = machine(raw["machine"]["name"])
    loop = sessions({**raw["edit_loop_sessions"], "table": raw["edit_loop"]})
    ratios = [round(s["crystal"] / s["iyi"], 2) for s in loop]
    tree = measured()
    # Counted here rather than by `measured()`, which measures that project's
    # lines and not its files. Both pages that talk about the project now read
    # this one number, including the subject line below.
    modules = bench_modules(readme, tree["generated"])

    facts = {
        # Every one is counted, every one is the same on any full clone, so all
        # of them are structural and render flat. `project()` refuses a shallow
        # clone; `bench_modules()` refuses a count README.md contradicts.
        "structural": {**tree, **project(), "modules": modules},
        "recorded": {
            "edit_loop": {
                # The claim, which is machine-independent and held across every
                # session BENCHMARKS.md publishes.
                "claim": {
                    "kind": "ratio",
                    "value": float(raw["edit_loop_ratio"]["times"]),
                    "unit": "x",
                    "against": "crystal",
                    "sense": "less",
                },
                "best": {
                    k: float(v) for k, v in raw["edit_loop"].items() if k != "go"
                },
                "sessions": loop,
                "ratios": ratios,
                # The commands as bench/incremental.py runs them, so the chart
                # labels its rows from the same record as its bars. `…` is
                # `--use-iyimod mods --emit-iyimod mods`, elided the way the
                # bench elides it rather than dropped, because a picture that
                # hid the flags would claim an ergonomics this does not have.
                "series": [
                    {"key": "iyi", "label": "iyi build … -o app main.iyi"},
                    {"key": "crystal", "label": "crystal build -o app main.cr"},
                ],
                "unit": "s",
                "machine": default_machine,
                "command": COMMANDS["edit_loop"],
                "subject": f"one line changed in one of {modules} modules",
            },
            "hello_binary": {
                "iyi": {
                    "kb": int(raw["hello_binary"]["kb"].replace(",", "")),
                    "ms": float(raw["hello_binary"]["ms"]),
                },
                "crystal": {
                    "kb": int(raw["crystal_binary"]["kb"].replace(",", "")),
                    "ms": float(raw["crystal_binary"]["ms"]),
                },
                "machine": MACHINES["hello_binary"],
                "command": COMMANDS["hello_binary"],
                "subject": 'puts "hello"',
            },
            "runtime": {
                "rows": [
                    {
                        "workload": label,
                        "as_it_runs": float(raw[key]["as_it_runs"]),
                        "gc_off": float(raw[key]["gc_off"]),
                    }
                    for label, key in (
                        ("arithmetic", "runtime_arithmetic"),
                        ("array append and read", "runtime_array"),
                        ("hash insert and read", "runtime_hash"),
                        ("string building", "runtime_string"),
                    )
                ],
                "unit": "x",
                "note": "under 1.00 is iyi ahead",
                "machine": default_machine,
                "command": COMMANDS["runtime_string"],
                "subject": "the same program under both libraries",
            },
            # The measurement iyi loses: a cold build of a generated pair, iyi
            # against `go build`. A page that states the edit loop and not this
            # would be stating the half that goes iyi's way.
            "full_build": {
                "lines": int(raw["full_build"]["lines"].replace(",", "")),
                "iyi": float(raw["full_build"]["iyi"]),
                "go": float(raw["full_build"]["go"]),
                "unit": "s",
                "machine": default_machine,
                "command": COMMANDS["full_build"],
                "subject": "a full build of lines no build has seen",
            },
            "front_end": {
                "seconds": float(raw["front_end"]["seconds"]),
                "unit": "s",
                "machine": default_machine,
                "command": COMMANDS["front_end"],
                "subject": "the front end answering hello, before any code is generated",
            },
            # Counted, not timed: bytes of grounding pack against bytes of
            # source, and prompt tokens spent by a model writing against it.
            # README.md names no machine for either, because neither is a
            # duration, so the stamp says so rather than borrowing one.
            "context_pack": {
                **context_scope(),
                "size_low": int(raw["context_pack"]["size_low"]),
                "size_high": int(raw["context_pack"]["size_high"]),
                "tokens_low": int(raw["context_tokens"]["low"]),
                "tokens_high": int(raw["context_tokens"]["high"]),
                "runs_where": raw["context_runs"]["where"],
                "rounds_tied": raw["context_rounds"]["tied"],
                "rounds_lost": raw["context_rounds"]["lost"],
                "unit": "%",
                "machine": None,
                "command": COMMANDS["context_pack"],
                "subject": "an edit grounded by iyi mod context, against the sources it replaces",
            },
        },
        "provenance": {
            "structural_source": (
                "bench/doc_numbers.py measured(), the bench's own project "
                "generator, and git"
            ),
            "recorded_source": "README.md and BENCHMARKS.md, parsed",
            "generator": "bench/site_facts.py",
        },
    }
    return facts, []


def main() -> int:
    facts, missing = build()
    if missing:
        print("bench/site_facts.py: the site's numbers lost their source\n")
        for line in missing:
            print(f"  {line}")
        print(
            "\nFix the pattern or the sentence. Do not type the number into the "
            "site: a transcribed figure is the artifact this project argues "
            "against, and two of them were already stale when this was written."
        )
        return 1

    if "--check" in sys.argv:
        n = len(facts["structural"]) + len(facts["recorded"])
        print(f"bench/site_facts.py: {n} fact groups, every pattern still matching")
        return 0

    print(json.dumps(facts, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
