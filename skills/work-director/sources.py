#!/usr/bin/env python3
"""Write one file per source for the work director's sense pass.

  python3 -I sources.py calls --days 7 --out DIR    # one file per day in the configured Notion calls data source
  python3 -I sources.py slack --days 7 --out DIR    # one file per thread in the configured Slack channel

Settings come from the workspace's work-director config.json (sources.*). Credentials NOTION_API_TOKEN,
SLACK_TOKEN and SLACK_COOKIE come from the env file it names (sources.envFile).
"""
import argparse, datetime, importlib.util, json, os, urllib.parse, urllib.request

spec = importlib.util.spec_from_file_location("state", os.path.join(os.path.dirname(os.path.abspath(__file__)), "state.py"))
state = importlib.util.module_from_spec(spec)
spec.loader.exec_module(state)
CONFIG = state.config()
NVER = "2025-09-03"
TEXT_BLOCKS = ("paragraph", "bulleted_list_item", "numbered_list_item", "toggle", "quote", "callout", "to_do")


def creds():
    env = state.setting(CONFIG, "sources.envFile")
    out = {}
    with open(env if os.path.isabs(env) else os.path.join(state.ROOT, env)) as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                out[k] = v.strip().strip('"').strip("'")
    return out


C = creds()


def notion(path, body=None, method="POST"):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request("https://api.notion.com/v1" + path, data=data, method=method, headers={
        "Authorization": "Bearer " + C["NOTION_API_TOKEN"], "Notion-Version": NVER, "Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=30))


def slack(method, **params):
    req = urllib.request.Request(f"https://slack.com/api/{method}?" + urllib.parse.urlencode(params), headers={
        "Authorization": "Bearer " + C["SLACK_TOKEN"], "Cookie": "d=" + C["SLACK_COOKIE"]})
    data = json.load(urllib.request.urlopen(req, timeout=30))
    if not data.get("ok"):
        raise SystemExit(f"slack {method}: {data.get('error')}")
    return data


def plain(block):
    body = block.get(block.get("type"), {})
    return "".join(x.get("plain_text", "") for x in body.get("rich_text") or body.get("caption") or [])


def blocks(block_id, depth=0):
    cursor, lines = None, []
    while True:
        page = notion(f"/blocks/{block_id}/children?page_size=100" + (f"&start_cursor={cursor}" if cursor else ""), method="GET")
        for b in page.get("results", []):
            kind, text = b.get("type"), plain(b).strip()
            if kind.startswith("heading"):
                lines.append(("#" * int(kind[-1])) + " " + text)
            elif kind in TEXT_BLOCKS and text:
                lines.append("  " * depth + "- " + text)
            if b.get("has_children") and kind != "child_page" and depth < 3:
                lines.extend(blocks(b["id"], depth + 1))
        if not page.get("has_more"):
            return lines
        cursor = page["next_cursor"]


def cmd_calls(days, out):
    calls_ds = state.setting(CONFIG, "sources.notionCallsDataSource")
    dated = CONFIG["sources"].get("notionDateProperty") or "Date"
    since = (datetime.date.today() - datetime.timedelta(days=days)).isoformat()
    query = {"page_size": 100, "filter": {"property": dated, "date": {"on_or_after": since}},
             "sorts": [{"property": dated, "direction": "ascending"}]}
    notes, cursor = {}, None
    while True:
        found = notion(f"/data_sources/{calls_ds}/query", {**query, **({"start_cursor": cursor} if cursor else {})})
        for page in found["results"]:
            day = page["properties"][dated]["date"]["start"][:10]
            notes.setdefault(day, []).append(
                f"Source: Notion call notes · {day}\nLink: {page['url']}\n\n" + "\n".join(blocks(page["id"])) + "\n")
        if not found.get("has_more"):
            break
        cursor = found["next_cursor"]
    for day, of_day in notes.items():
        path = os.path.join(out, f"calls-{day}.md")
        with open(path, "w") as f:
            f.write("\n".join(of_day))
        print(path)

def cmd_slack(days, out):
    channel = state.setting(CONFIG, "sources.slackChannel")
    channel_name = CONFIG["sources"].get("slackChannelName") or channel
    host = state.setting(CONFIG, "sources.slackHost").rstrip("/")
    oldest = (datetime.datetime.now() - datetime.timedelta(days=days)).timestamp()
    names, cursor = {}, None

    def name(user):
        if user and user not in names:
            info = slack("users.info", user=user)["user"]
            names[user] = info.get("real_name") or info.get("name") or user
        return names.get(user, "unknown")

    while True:
        page = slack("conversations.history", channel=channel, oldest=f"{oldest:.6f}", limit=100, **({"cursor": cursor} if cursor else {}))
        for msg in page.get("messages", []):
            if not (msg.get("text") or "").strip():
                continue
            thread = slack("conversations.replies", channel=channel, ts=msg["ts"], limit=200)["messages"] if msg.get("reply_count") else [msg]
            day = datetime.datetime.fromtimestamp(float(msg["ts"])).date().isoformat()
            link = f"{host}/archives/{channel}/p{msg['ts'].replace('.', '')}"
            path = os.path.join(out, f"slack-{day}-{msg['ts'].replace('.', '')}.md")
            with open(path, "w") as f:
                f.write(f"Source: Slack #{channel_name} · {day} · {name(msg.get('user'))}\nLink: {link}\n\n")
                for m in thread:
                    f.write(f"[{name(m.get('user'))}] {m.get('text', '').strip()}\n\n")
            print(path)
        cursor = (page.get("response_metadata") or {}).get("next_cursor")
        if not cursor:
            return


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("source", choices=["calls", "slack"])
    parser.add_argument("--days", type=int, default=7)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    os.makedirs(args.out, exist_ok=True)
    (cmd_calls if args.source == "calls" else cmd_slack)(args.days, args.out)
