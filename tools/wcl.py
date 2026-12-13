import json, os, time, base64, urllib.request, urllib.parse, urllib.error

GUILD = ("Sonder", "pvp", "us")
RAIDS = {"hyjal": "Hyjal Summit", "bd": "Barrow Deeps", "ony": "Onyxia"}
HOSTS = ["forever.warcraftlogs.com", "www.warcraftlogs.com", "classic.warcraftlogs.com", "fresh.warcraftlogs.com", "vanilla.warcraftlogs.com"]
errors = []


def post(url, data, headers):
    req = urllib.request.Request(url, data=data, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"{e.code} {e.read()[:200].decode(errors='replace')}")


def token(host):
    auth = base64.b64encode(f"{os.environ['WCL_CLIENT_ID']}:{os.environ['WCL_CLIENT_SECRET']}".encode()).decode()
    body = urllib.parse.urlencode({"grant_type": "client_credentials"}).encode()
    return post(f"https://{host}/oauth/token", body, {"Authorization": "Basic " + auth})["access_token"]


def gql(host, tok, query, variables=None):
    body = json.dumps({"query": query, "variables": variables or {}}).encode()
    out = post(f"https://{host}/api/v2/client", body, {"Authorization": "Bearer " + tok, "Content-Type": "application/json"})
    if out.get("errors"):
        raise RuntimeError(json.dumps(out["errors"])[:400])
    return out["data"]


ZONES_Q = "{worldData{expansions{id name zones{id name encounters{id name}}}}}"


def find_host():
    for host in HOSTS:
        try:
            tok = token(host)
            exps = gql(host, tok, ZONES_Q)["worldData"]["expansions"]
        except Exception as e:
            errors.append(f"{host}: {e}"[:400])
            continue
        zones = {}
        for ex in exps:
            for z in ex["zones"] or []:
                for key, name in RAIDS.items():
                    if name.lower() in z["name"].lower() and key not in zones:
                        zones[key] = {"zoneID": z["id"], "zone": z["name"], "expansion": ex["name"], "encounters": z["encounters"]}
        if zones:
            return host, tok, zones
        errors.append(f"{host}: no matching zones")
    return None, None, {}


REPORTS_Q = """query($g:Int,$z:Int,$p:Int){reportData{reports(guildID:$g,zoneID:$z,limit:25,page:$p){has_more_pages
data{code startTime fights(killType:Encounters){id encounterID kill fightPercentage startTime endTime}}}}}"""
TABLE_Q = """query($c:String,$f:[Int]){reportData{report(code:$c){table(dataType:DamageTaken,fightIDs:$f)}}}"""


def main():
    host, tok, zones = find_host()
    if not os.environ.get("WCL_CLIENT_ID") or not os.environ.get("WCL_CLIENT_SECRET"):
        errors.insert(0, "WCL_CLIENT_ID or WCL_CLIENT_SECRET is empty in the workflow")
    out = {"updated": int(time.time()), "host": host, "guild": None, "raids": {}, "errors": errors}
    if not host:
        return out
    try:
        g = gql(host, tok, "query($n:String,$s:String,$r:String){guildData{guild(name:$n,serverSlug:$s,serverRegion:$r){id name server{name slug}}}}",
                {"n": GUILD[0], "s": GUILD[1], "r": GUILD[2]})["guildData"]["guild"]
        out["guild"] = g
    except Exception as e:
        errors.append(f"guild: {e}"[:400])
        g = None
    for key, z in zones.items():
        encs = {str(e["id"]): {"name": e["name"], "pulls": 0, "kills": 0, "wipes": 0, "best": None, "fastest": None, "dmg": []} for e in z["encounters"]}
        raid = {"zoneID": z["zoneID"], "zone": z["zone"], "encounters": encs}
        out["raids"][key] = raid
        if not g:
            continue
        seen, last_kill = set(), {}
        page = 1
        while page <= 10:
            try:
                r = gql(host, tok, REPORTS_Q, {"g": g["id"], "z": z["zoneID"], "p": page})["reportData"]["reports"]
            except Exception as e:
                errors.append(f"reports {key}: {e}"[:400])
                break
            for rep in r["data"]:
                for f in rep["fights"] or []:
                    e = encs.get(str(f["encounterID"]))
                    if not e:
                        continue
                    stamp = (f["encounterID"], round((rep["startTime"] + f["startTime"]) / 20000))
                    if stamp in seen:
                        continue
                    seen.add(stamp)
                    e["pulls"] += 1
                    dur = round((f["endTime"] - f["startTime"]) / 1000)
                    if f["kill"]:
                        e["kills"] += 1
                        e["fastest"] = dur if e["fastest"] is None else min(e["fastest"], dur)
                        t = rep["startTime"] + f["startTime"]
                        if t > last_kill.get(str(f["encounterID"]), (0,))[0]:
                            last_kill[str(f["encounterID"])] = (t, rep["code"], f["id"])
                    else:
                        e["wipes"] += 1
                        p = f.get("fightPercentage")
                        if p is not None:
                            e["best"] = p if e["best"] is None else min(e["best"], p)
            if not r["has_more_pages"]:
                break
            page += 1
        for eid, (_, code, fid) in last_kill.items():
            try:
                t = gql(host, tok, TABLE_Q, {"c": code, "f": [fid]})["reportData"]["report"]["table"]
                entries = (t.get("data") or t).get("entries", [])
                total = sum(x.get("total", 0) for x in entries) or 1
                encs[eid]["dmg"] = [{"name": x["name"], "school": x.get("type"), "pct": round(x.get("total", 0) / total * 100, 1)}
                                    for x in sorted(entries, key=lambda x: -x.get("total", 0))[:10]]
                encs[eid]["dmgFrom"] = code
            except Exception as e:
                errors.append(f"dmg {eid}: {e}"[:400])
    return out


if __name__ == "__main__":
    data = main()
    os.makedirs("data", exist_ok=True)
    path = "data/wcl.json"
    try:
        old = json.load(open(path))
    except Exception:
        old = {}
    if {k: v for k, v in old.items() if k != "updated"} != {k: v for k, v in data.items() if k != "updated"}:
        with open(path, "w") as f:
            json.dump(data, f, indent=1)
