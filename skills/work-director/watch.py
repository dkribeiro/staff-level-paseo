#!/usr/bin/env python3
"""Compute each running front's verdict from the sources. The model reads the verdict; it never decides it.

  python3 -I watch.py [--json]

Tickets come from each front's query: config tracker.queryCommand, or GitHub Issues (tracker.type github-issues), or none.
PRs come from config pullRequests.queryCommand, or else GitHub (config github), or none. The orchestrator comes from
its Paseo record, pauses from the usage guard. Nothing is read from stored copies. Verdicts, first match wins:
  done              the query finds tickets, all closed, and no open PR; never without a tracker
  limit-breach      the orchestrator runs on a provider in config forbiddenProviders
  error             a tracker or PR command failed, did not finish, or printed something else than asked; nothing is known
  paused            the usage guard paused the orchestrator, and it has stopped
  teammate-overlap  an open PR on the front's tickets has another author
  waiting-on-user   an open PR carries a hold label (config holdLabels)
  no-orchestrator   the front names no orchestrator, or its Paseo record is gone or archived
  fix-loop          an open PR has red CI and limits.fixLoopCommits (4) or more commits in 24 hours
  stuck             no PR change and no orchestrator activity in limits.stuckHours (24)
  orchestrator-idle the orchestrator ended its turn and the front is not done
  moving            anything else
"""
import concurrent.futures, datetime, glob, importlib.util, json, os, shlex, subprocess, sys

spec = importlib.util.spec_from_file_location("state", os.path.join(os.path.dirname(os.path.abspath(__file__)), "state.py"))
state = importlib.util.module_from_spec(spec)
spec.loader.exec_module(state)

CONFIG = state.config()
LIMITS = state.limits(CONFIG)
TRACKER = CONFIG.get("tracker") or {}
TRACKER_TYPE = TRACKER.get("type") or ("command" if TRACKER else None)
if TRACKER_TYPE not in (None, "command", "github-issues"):
    state.fail(f"{state.CONFIG}: unknown tracker.type {TRACKER_TYPE!r}; use github-issues, or give tracker.queryCommand")
PRS = "command" if "pullRequests" in CONFIG else "github" if "github" in CONFIG else None
OWNER = state.setting(CONFIG, "github.owner") if "github" in CONFIG or TRACKER_TYPE == "github-issues" else None
USER_LOGIN = (state.setting(CONFIG, "pullRequests.login") if PRS == "command"
              else state.setting(CONFIG, "github.login") if PRS == "github" else None)
QUERY = state.command(CONFIG, "tracker.queryCommand") if TRACKER_TYPE == "command" else None
PR_QUERY = state.command(CONFIG, "pullRequests.queryCommand") if PRS == "command" else None
PR_FIELDS = ("ref", "author", "url", "updated", "labels", "ci", "commits24h")
PASEO_HOME = os.path.expanduser(os.environ.get("PASEO_HOME") or "~/.paseo")
GUARD = os.path.join(PASEO_HOME, "plugin-data/staff-level-paseo/automation.json")
HOLD_DEFAULT = ["needs-decision", "needs-human-review", "needs-input", "do not merge"]
HOLD = set(HOLD_DEFAULT if CONFIG.get("holdLabels") is None else CONFIG["holdLabels"])
FORBIDDEN = set(CONFIG.get("forbiddenProviders") or [])
OPEN_FILTER = TRACKER.get("openFilter") or ("{query} is:open" if TRACKER_TYPE == "github-issues"
                                            else "({query}) AND statusCategory != Done")
RED = {"FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"}
NOW = datetime.datetime.now(datetime.timezone.utc)
DAY = datetime.timedelta(hours=24)
BUSY = {"running", "initializing"}
# For a command that hangs, such as one that waits for a password. Short, and the fronts are read at the same
# time, so that the verdicts arrive before the caller gives up on this script, often after two minutes.
COMMAND_SECONDS = 30


class SourceError(Exception):
    """A source could not be read. Its absence of results means nothing."""


def when(value):
    return datetime.datetime.fromisoformat(value.replace("Z", "+00:00")) if value else None


def run(argv):
    try:
        out = subprocess.run(argv, capture_output=True, text=True, cwd=state.ROOT, timeout=COMMAND_SECONDS)
    except subprocess.TimeoutExpired:
        raise SourceError(f"`{shlex.join(argv)}` did not finish in {COMMAND_SECONDS} seconds")
    except OSError as error:
        raise SourceError(f"{argv[0]}: {error.strerror}")
    if out.returncode != 0:
        raise SourceError(f"`{shlex.join(argv)}` exited {out.returncode}: {out.stderr.strip()[:200]}")
    return out.stdout


def run_json(argv):
    out = run(argv)
    try:
        return json.loads(out)
    except ValueError:
        raise SourceError(f"`{shlex.join(argv)}` printed no JSON")


def search(query):
    """Ticket key to status."""
    if TRACKER_TYPE == "github-issues":
        # gh quotes an argument that has spaces, so each search term is its own argument.
        rows = run_json(["gh", "search", "issues", "--owner", OWNER, "--limit", "1000",
                         "--json", "number,repository,state", "--", *shlex.split(query)])
        return {f"{r['repository']['name']}#{r['number']}": r["state"] for r in rows}
    # Contract: one ticket per line, tab-separated, key first and status last.
    rows = [line.split("\t") for line in run([*QUERY, query]).splitlines() if line.strip()]
    for cols in rows:
        if len(cols) < 2:
            raise SourceError(f"tracker.queryCommand printed a line that is not key, tab, status: {cols[0][:100]!r}")
    return {cols[0]: cols[-1] for cols in rows}


def tickets(query):
    """Open tickets, and the keys whose PRs to read."""
    if not TRACKER_TYPE or not query:
        return {}, []
    # A tracker CLI may cap its rows, so open tickets get their own query.
    open_now = search(OPEN_FILTER.replace("{query}", query))
    # With nothing open, a PR left open on a closed ticket still counts.
    return open_now, list(open_now or search(query))


def pr_facts(ref, repo, number):
    d = run_json(["gh", "pr", "view", str(number), "-R", repo, "--json",
                  "author,updatedAt,labels,statusCheckRollup,commits,url"])
    checks = [c.get("conclusion") or c.get("state") for c in d["statusCheckRollup"]]
    return {
        "ref": ref,
        "author": d["author"]["login"],
        "url": d["url"],
        "ci": "red" if any(c in RED for c in checks) else "pending" if any(c in (None, "PENDING", "IN_PROGRESS", "QUEUED") for c in checks) else "green",
        "commits24h": sum(1 for c in d["commits"] if when(c["committedDate"]) > NOW - DAY),
        "hold": sorted({l["name"] for l in d["labels"]} & HOLD),
        "updated": d["updatedAt"],
    }


def github_prs(keys):
    found = {}
    for key in keys:
        if TRACKER_TYPE == "github-issues":
            name, number = key.split("#")
            issue = run_json(["gh", "issue", "view", number, "-R", f"{OWNER}/{name}", "--json", "closedByPullRequestsReferences"])
            for pr in issue["closedByPullRequestsReferences"]:
                owner, repo = pr["repository"]["owner"]["login"], pr["repository"]["name"]
                # The reference carries no state, so merged and closed PRs are dropped here.
                if run_json(["gh", "pr", "view", str(pr["number"]), "-R", f"{owner}/{repo}", "--json", "state"])["state"] == "OPEN":
                    ref = f"{repo}#{pr['number']}" if owner == OWNER else f"{owner}/{repo}#{pr['number']}"
                    found[ref] = (f"{owner}/{repo}", pr["number"])
        else:
            for pr in run_json(["gh", "search", "prs", "--owner", OWNER, "--state", "open", key,
                                "--json", "number,repository"]):
                repo = pr["repository"]["name"]
                found[f"{repo}#{pr['number']}"] = (f"{OWNER}/{repo}", pr["number"])
    return [pr_facts(ref, *where) for ref, where in found.items()]


def command_prs(keys):
    found = {}
    for key in keys:
        rows = run_json([*PR_QUERY, key])
        if not isinstance(rows, list):
            raise SourceError(f"pullRequests.queryCommand printed no JSON list for {key}")
        for pr in rows:
            missing = [f for f in PR_FIELDS if f not in pr]
            if missing or pr["ci"] not in ("red", "green", "pending") or not isinstance(pr["labels"], list):
                raise SourceError(f"pullRequests.queryCommand: bad PR for {key}: needs {', '.join(PR_FIELDS)}; "
                                  "ci red, green or pending; labels a list")
            found[pr["ref"]] = {**{f: pr[f] for f in PR_FIELDS if f != "labels"}, "hold": sorted(set(pr["labels"]) & HOLD)}
    return list(found.values())


def agent(agent_id):
    """The live record of an agent. An archived one cannot take a prompt, so it counts as none."""
    for path in glob.glob(os.path.join(PASEO_HOME, "agents", "*", f"{agent_id}.json")):
        with open(path) as f:
            d = json.load(f)
        if d.get("archivedAt"):
            return None
        return {"status": d.get("lastStatus"), "provider": d.get("provider"), "activity": d.get("lastActivityAt")}
    return None


def paused():
    try:
        with open(GUARD) as f:
            saved = json.load(f)
        # The plugin writes `waiting`; its versions before the native merge wrote `pausedAgents`.
        waiting = saved.get("waiting", saved.get("pausedAgents", []))
        return {p["agentId"]: p.get("resumeAfter") for p in waiting}
    except FileNotFoundError:
        return {}


def verdict(front, pauses):
    orch = agent(front["orchestrator"]) if front["orchestrator"] else None
    forbidden = bool(orch) and orch.get("provider") in FORBIDDEN
    visible = bool(PRS and TRACKER_TYPE and front["tickets"])
    facts = {"openTickets": {}, "openPrs": [], "prsVisible": visible, "orchestrator": orch}
    try:
        open_tickets, keys = tickets(front["tickets"])
        prs = (command_prs if PRS == "command" else github_prs)(keys) if visible else []
        activity = [when(p["updated"]) for p in prs if p.get("updated")] + ([when(orch["activity"])] if orch and orch.get("activity") else [])
        recent = bool(activity) and max(activity) >= NOW - datetime.timedelta(hours=LIMITS["stuckHours"])
        looping = any(p["ci"] == "red" and p["commits24h"] >= LIMITS["fixLoopCommits"] for p in prs)
    except (SourceError, AttributeError, KeyError, TypeError, ValueError) as error:
        facts["error"] = str(error) if isinstance(error, SourceError) else f"unexpected source output: {error!r}"
        return ("limit-breach" if forbidden else "error"), facts
    facts.update(openTickets=open_tickets, openPrs=prs)
    if keys and not open_tickets and not prs:
        return "done", facts
    if forbidden:
        return "limit-breach", facts
    # The guard also lists an agent that it asked to pause and that still works.
    if front["orchestrator"] in pauses and not (orch and orch["status"] in BUSY):
        facts["resumeAfter"] = pauses[front["orchestrator"]]
        return "paused", facts
    if any(p["author"] != USER_LOGIN for p in prs):
        return "teammate-overlap", facts
    if any(p.get("hold") for p in prs):
        return "waiting-on-user", facts
    if not orch:
        return "no-orchestrator", facts
    if looping:
        return "fix-loop", facts
    if not recent:
        return "stuck", facts
    if orch and orch.get("status") == "idle":
        return "orchestrator-idle", facts
    return "moving", facts


def main():
    pauses = paused()
    running = {fid: fr for fid, fr in state.load()["fronts"].items() if fr["state"] == "running"}
    with concurrent.futures.ThreadPoolExecutor() as pool:
        verdicts = pool.map(lambda front: verdict(front, pauses), running.values())
        results = [{"front": fid, "verdict": v, "facts": facts} for fid, (v, facts) in zip(running, verdicts)]
    if "--json" in sys.argv:
        print(json.dumps(results, indent=2))
        return
    for r in results:
        f = r["facts"]
        status = (f["orchestrator"] or {}).get("status", "none")
        if "error" in f:
            print(f"{r['front']}: {r['verdict']} · {f['error']} · orchestrator {status}")
            continue
        count = f"{len(f['openTickets'])} tickets open" if TRACKER_TYPE else "no tracker"
        prs = ", ".join(f"{p['ref']} {p['ci']}" for p in f["openPrs"]) or ("no open PR" if f["prsVisible"] else "PRs not visible")
        print(f"{r['front']}: {r['verdict']} · {count} · {prs} · orchestrator {status}")
    if not results:
        print("no running fronts")


if __name__ == "__main__":
    main()
