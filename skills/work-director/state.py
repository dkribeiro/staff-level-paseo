#!/usr/bin/env python3
"""The only writer of the work director's state. Every write is checked and logged.

  python3 -I state.py show [ID] [--json]
  python3 -I state.py add ID --goal G --domain D --source S [--source S] [--tickets QUERY] [--state candidate] [--started-by director]
  python3 -I state.py edit ID [--goal G] [--domain D] [--tickets QUERY] [--orchestrator AGENT_ID] [--add-source S] --cause C
  python3 -I state.py move ID STATE --cause C [--source S]
  python3 -I state.py fact ID NAME VALUE --status confirmed|unconfirmed|unknown --source S
  python3 -I state.py propose ID --score 1-5 --summary T --evidence S [--evidence S]
  python3 -I state.py decide ID yes|no|later|redirect --words "the user's words" --where W [--until YYYY-MM-DD]
  python3 -I state.py redirect ID --cause C
  python3 -I state.py drift ID FIELD --stored X --observed Y --source S
  python3 -I state.py checked ID
  python3 -I state.py path add|remove ID --words "the user's words" --where W [--limit L]
  python3 -I state.py domain NAME WORKSPACE_ID
  python3 -I state.py reported
  python3 -I state.py log [--front ID] [--type T] [--since YYYY-MM-DD]

A source is a URL, a file under the workspace root, paseo:<agent id>, command:<the command you ran>,
or chat:<date and the user's words> for what the user told you in this chat.

The workspace root is $WORK_DIRECTOR_ROOT, or the current directory. Per-workspace settings (GitHub owner
and login, tracker, pull requests, limits, call and chat sources) live in <root>/_notes/harness/work-director/config.json.
"""
import argparse, datetime, fcntl, json, os, re, sys

ROOT = os.path.abspath(os.environ.get("WORK_DIRECTOR_ROOT") or os.getcwd())
HOME = f"{ROOT}/_notes/harness/work-director"
CONFIG = f"{HOME}/config.json"
STATE = f"{HOME}/fronts.json"
LOG = f"{HOME}/log.jsonl"
LOCK = f"{HOME}/.state.lock"
VERSION = 2
STATES = ("candidate", "proposed", "approved", "running", "held", "later", "declined", "done")
MOVES = {
    "candidate": {"proposed", "approved", "running", "held", "declined"},
    "proposed": {"candidate", "approved", "running", "held", "later", "declined"},
    "approved": {"running", "held", "declined"},
    "running": {"held", "done"},
    "held": {"candidate", "running", "declined", "done"},
    "later": {"candidate", "proposed"},
    "declined": {"candidate"},
    "done": {"running"},
}
ANSWERS = {"yes": "approved", "no": "declined", "later": "later", "redirect": None}
STATUSES = ("confirmed", "unconfirmed", "unknown")
EDITABLE = ("goal", "domain", "tickets", "orchestrator")
LIMITS = {"urgentHours": 4, "roomPct": 70, "orchestratorsPerRun": 1, "optionsShown": 4, "stuckHours": 24,
          "fixLoopCommits": 4, "redirectHours": 24}


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")


def fail(message):
    raise SystemExit(f"state.py: {message}")


def source(value):
    if not value or not value.strip():
        fail("a source is required")
    if re.match(r"^(https?://|paseo:[0-9a-f-]{8,}|command:.+|chat:\s*\S.*)", value):
        return value
    path = value.split(":")[0]
    if os.path.exists(path if os.path.isabs(path) else os.path.join(ROOT, path)):
        return value
    fail(f"source {value!r} is not a URL, an existing file, paseo:<agent id>, command:<command> or chat:<date and words>")


def load():
    if not os.path.exists(STATE):
        return {"version": VERSION, "lastReport": None, "paths": [], "domains": {}, "fronts": {}}
    with open(STATE) as f:
        data = json.load(f)
    if data.get("version") != VERSION:
        fail(f"{STATE} is not version {VERSION}; migrate it to version {VERSION} first")
    return data


def config():
    """Per-workspace settings. Relative paths in them resolve against the workspace root."""
    if not os.path.exists(CONFIG):
        fail(f"no {CONFIG}; create it as the work-director skill's Config section describes")
    with open(CONFIG) as f:
        return json.load(f)


def limits(cfg):
    """The configured limits over their defaults. A value that is not a positive number fails."""
    given = cfg.get("limits") or {}
    if not isinstance(given, dict):
        fail(f"{CONFIG}: limits must be an object")
    for key, value in given.items():
        if key in LIMITS and (isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 < value < float("inf")):
            fail(f"{CONFIG}: limits.{key} must be a positive number, not {value!r}")
    return {**LIMITS, **{k: v for k, v in given.items() if k in LIMITS}}


def setting(cfg, dotted):
    value = cfg
    for key in dotted.split("."):
        value = value.get(key) if isinstance(value, dict) else None
    if value in (None, "", []):
        fail(f"{CONFIG} has no {dotted!r}; see the work-director skill's Config section")
    return value


def command(cfg, dotted):
    """A configured command as an argv list; a relative program path resolves against the workspace root."""
    argv = list(setting(cfg, dotted))
    if "/" in argv[0] and not os.path.isabs(argv[0]):
        argv[0] = os.path.join(ROOT, argv[0])
    return argv


def front(data, front_id):
    if front_id not in data["fronts"]:
        fail(f"no front {front_id!r}; known: {', '.join(sorted(data['fronts']))}")
    return data["fronts"][front_id]


def events(front_id=None, kind=None, since=None):
    if not os.path.exists(LOG):
        return []
    with open(LOG) as f:
        rows = [json.loads(line) for line in f if line.strip()]
    return [r for r in rows if (front_id is None or r.get("front") == front_id)
            and (kind is None or r["type"] == kind) and (since is None or r["at"] >= since)]


class Writer:
    def __enter__(self):
        os.makedirs(HOME, exist_ok=True)
        self.lock = open(LOCK, "w")
        fcntl.flock(self.lock, fcntl.LOCK_EX)
        self.data, self.pending = load(), []
        return self

    def log(self, kind, front_id=None, **fields):
        self.pending.append({"at": now(), "type": kind, **({"front": front_id} if front_id else {}), **fields})

    def __exit__(self, kind, value, trace):
        if kind is None:
            tmp = STATE + ".tmp"
            with open(tmp, "w") as f:
                json.dump(self.data, f, indent=1)
            os.replace(tmp, STATE)
            with open(LOG, "a") as f:
                for row in self.pending:
                    f.write(json.dumps(row) + "\n")
        fcntl.flock(self.lock, fcntl.LOCK_UN)
        self.lock.close()


def move(w, front_id, target, cause, src=None):
    fr = front(w.data, front_id)
    if target not in STATES:
        fail(f"state must be one of {', '.join(STATES)}")
    if target not in MOVES[fr["state"]]:
        fail(f"{front_id}: {fr['state']} cannot move to {target}; allowed: {', '.join(sorted(MOVES[fr['state']])) or 'none'}")
    if target == "done" and not src:
        fail("moving to done needs --source: the evidence that the front is done")
    w.log("transition", front_id, **{"from": fr["state"], "to": target, "cause": cause, **({"source": source(src)} if src else {})})
    fr["state"] = target


def show(data, front_id, as_json):
    fronts = {front_id: front(data, front_id)} if front_id else data["fronts"]
    if as_json:
        print(json.dumps({**data, "fronts": fronts}, indent=1))
        return
    print(f"lastReport {data['lastReport']} · paths {', '.join(p['front'] for p in data['paths']) or 'none'}")
    for fid, fr in fronts.items():
        facts = "; ".join(f"{k}={v['value']} ({v['status']})" for k, v in fr["facts"].items())
        print(f"{fid} [{fr['state']}] {fr['goal']} · domain {fr['domain']} · orchestrator {fr['orchestrator'] or '-'}"
              f" · tickets {fr['tickets'] or '-'}" + (f" · {facts}" if facts else ""))


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("show"); s.add_argument("id", nargs="?"); s.add_argument("--json", action="store_true")
    s = sub.add_parser("add"); s.add_argument("id"); s.add_argument("--goal", required=True); s.add_argument("--domain", required=True)
    s.add_argument("--source", action="append", required=True); s.add_argument("--tickets", default="")
    s.add_argument("--state", default="candidate"); s.add_argument("--started-by", default="director", choices=("user", "director"))
    s = sub.add_parser("edit"); s.add_argument("id"); s.add_argument("--cause", required=True); s.add_argument("--add-source", action="append", default=[])
    for field in EDITABLE:
        s.add_argument(f"--{field}")
    s = sub.add_parser("move"); s.add_argument("id"); s.add_argument("state"); s.add_argument("--cause", required=True); s.add_argument("--source")
    s = sub.add_parser("fact"); s.add_argument("id"); s.add_argument("name"); s.add_argument("value")
    s.add_argument("--status", required=True, choices=STATUSES); s.add_argument("--source", required=True)
    s = sub.add_parser("propose"); s.add_argument("id"); s.add_argument("--score", type=int, required=True, choices=range(1, 6))
    s.add_argument("--summary", required=True); s.add_argument("--evidence", action="append", required=True)
    s = sub.add_parser("decide"); s.add_argument("id"); s.add_argument("answer", choices=ANSWERS)
    s.add_argument("--words", required=True); s.add_argument("--where", required=True); s.add_argument("--until")
    s = sub.add_parser("redirect"); s.add_argument("id"); s.add_argument("--cause", required=True)
    s = sub.add_parser("drift"); s.add_argument("id"); s.add_argument("field"); s.add_argument("--stored", required=True)
    s.add_argument("--observed", required=True); s.add_argument("--source", required=True)
    s = sub.add_parser("checked"); s.add_argument("id")
    s = sub.add_parser("path"); s.add_argument("action", choices=("add", "remove")); s.add_argument("id")
    s.add_argument("--words", required=True); s.add_argument("--where", required=True); s.add_argument("--limit", default="")
    s = sub.add_parser("domain"); s.add_argument("name"); s.add_argument("workspace")
    sub.add_parser("reported")
    s = sub.add_parser("log"); s.add_argument("--front"); s.add_argument("--type"); s.add_argument("--since")
    a = p.parse_args()

    if a.cmd == "show":
        return show(load(), a.id, a.json)
    if a.cmd == "log":
        for row in events(a.front, a.type, a.since):
            print(json.dumps(row))
        return
    with Writer() as w:
        d = w.data
        if a.cmd == "add":
            if a.id in d["fronts"]:
                fail(f"front {a.id!r} exists")
            if not re.match(r"^[a-z0-9]+(-[a-z0-9]+)*$", a.id):
                fail("front id must be kebab-case")
            if a.state not in ("candidate", "running"):
                fail("a new front starts as candidate, or running for an orchestrator the user started")
            if a.domain not in d["domains"]:
                fail(f"unknown domain {a.domain!r}; add it with: state.py domain NAME WORKSPACE_ID")
            d["fronts"][a.id] = {"goal": a.goal, "domain": a.domain, "state": a.state, "tickets": a.tickets,
                                 "sources": [source(x) for x in a.source], "orchestrator": "", "startedBy": a.started_by,
                                 "facts": {}, "lastCheck": None}
            w.log("add", a.id, goal=a.goal, state=a.state, sources=a.source)
        elif a.cmd == "edit":
            fr = front(d, a.id)
            changes = {f: getattr(a, f) for f in EDITABLE if getattr(a, f) is not None}
            if changes.get("domain") and changes["domain"] not in d["domains"]:
                fail(f"unknown domain {changes['domain']!r}")
            if changes.get("orchestrator") and not re.match(r"^[0-9a-f-]{36}$", changes["orchestrator"]):
                fail("orchestrator must be a full Paseo agent id")
            if not changes and not a.add_source:
                fail("nothing to edit")
            for f, v in changes.items():
                w.log("edit", a.id, field=f, old=fr[f], new=v, cause=a.cause)
                fr[f] = v
            for x in a.add_source:
                fr["sources"].append(source(x))
                w.log("edit", a.id, field="sources", new=x, cause=a.cause)
        elif a.cmd == "move":
            move(w, a.id, a.state, a.cause, a.source)
        elif a.cmd == "fact":
            fr = front(d, a.id)
            if a.status != "unknown" and not a.value.strip():
                fail("a confirmed or unconfirmed fact needs a value")
            fr["facts"][a.name] = {"value": a.value, "status": a.status, "source": source(a.source), "at": now()}
            w.log("fact", a.id, name=a.name, value=a.value, status=a.status, source=a.source)
        elif a.cmd == "propose":
            fr = front(d, a.id)
            w.log("proposal", a.id, score=a.score, summary=a.summary, evidence=[source(x) for x in a.evidence])
            if fr["state"] != "proposed":
                move(w, a.id, "proposed", f"proposed with score {a.score}")
        elif a.cmd == "decide":
            fr = front(d, a.id)
            if a.answer == "later" and not a.until:
                fail("later needs --until YYYY-MM-DD")
            w.log("decision", a.id, answer=a.answer, words=a.words, where=a.where, **({"until": a.until} if a.until else {}))
            target = ANSWERS[a.answer]
            if target and fr["state"] != target:
                move(w, a.id, target, f"the user answered {a.answer}")
        elif a.cmd == "redirect":
            front(d, a.id)
            hours = limits(config() if os.path.exists(CONFIG) else {})["redirectHours"]
            last = [e["at"] for e in events(a.id, "redirect")]
            if last and datetime.datetime.fromisoformat(max(last)) > datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=hours):
                fail(f"{a.id} had a redirect at {max(last)}; at most one per {hours} hours")
            w.log("redirect", a.id, cause=a.cause)
        elif a.cmd == "drift":
            front(d, a.id)
            w.log("drift", a.id, field=a.field, stored=a.stored, observed=a.observed, source=source(a.source))
        elif a.cmd == "checked":
            front(d, a.id)["lastCheck"] = now()
        elif a.cmd == "path":
            front(d, a.id)
            d["paths"] = [x for x in d["paths"] if x["front"] != a.id]
            if a.action == "add":
                d["paths"].append({"front": a.id, "limit": a.limit, "set": now()[:10]})
            w.log("path", a.id, action=a.action, limit=a.limit, words=a.words, where=a.where)
        elif a.cmd == "domain":
            if not re.match(r"^wks_[0-9a-f]+$", a.workspace):
                fail("workspace must be a Paseo workspace id (wks_...)")
            d["domains"][a.name] = a.workspace
            w.log("domain", name=a.name, workspace=a.workspace)
        elif a.cmd == "reported":
            d["lastReport"] = now()


if __name__ == "__main__":
    main()
