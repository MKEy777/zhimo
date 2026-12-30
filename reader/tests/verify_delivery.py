"""Read-only check of the distributed UI and recorded results, without a live server."""
from __future__ import annotations

import hashlib
import json
import re
import sys
from pathlib import Path
from statistics import median


def check(condition: bool, description: str) -> None:
    if not condition:
        raise SystemExit("未通过 · " + description)


def verify_lexicon(reader: Path, data: dict, bundle: str) -> None:
    sys.path.insert(0, str(reader.parent))
    from reader.backend.catalog import Catalog
    from reader.lexicon_check import audit
    catalog = Catalog(reader.parent)
    current = audit(catalog)
    check(not current["problems"], "词条或原文位置需核对")
    for k, value in data["lexicon"].items():
        # A copy of this folder can have different filesystem timestamps.
        if k != "revision":
            check(current[k] == value, "词库指标不一致 " + k)
    sources = {item["path"]: item for item in data["sources"]}
    for item in data.get("sourceUpdates", []):
        check(item["path"] in sources, "源文件更新缺少原始记录 " + item["path"])
        sources[item["path"]] = item
    for item in sources.values():
        file = reader / item["path"]
        check(file.is_file() and file.stat().st_size == item["bytes"]
              and hashlib.sha256(file.read_bytes()).hexdigest() == item["sha256"],
              "源文件变化 " + item["path"])
    entries = catalog.terms
    volumes = {p["doc"] for t in entries for p in t.meta["citations"]}
    manuscripts = {catalog.docs[v].path for v in volumes}
    lines = {path: path.read_text(encoding="utf-8-sig").splitlines() for path in manuscripts}
    check(len(entries) == len(data["termIndex"]), "独立概念数量变化")
    check(len({p["quote"] for t in entries for p in t.meta["citations"]}) == data["distinctQuotes"],
          "去重引文数变化")
    for term in entries:
        citations = term.meta["citations"]
        locations = [[p["doc"], p["i"], p["line"]] for p in citations]
        check(data["termIndex"].get(term.id) == {"title":term.title,"locations":locations},
              "词条或定位变化 " + term.title)
        for p in citations:
            raw = lines[catalog.docs[p["doc"]].path]
            check(0 < p["line"] <= len(raw) and p["quote"] in raw[p["line"]-1],
                  "引文与书稿行不符 " + term.title)
    for key in ("citations", "reading", "performance", "knowledge", "claims", "localSearch"):
        result = data[key]
        check(result["bundle"] == data["bundle"] and result.get("passed", True)
              and not result.get("errors") and not result.get("failures"),
              "原验收构建或结果不一致 " + key)
    loc = data["citations"]
    check(loc["entries"] == current["terms"] and loc["expected"] == loc["checked"] == current["citations"],
          "词条引文未完整复验")
    check(loc["revision"] == data["reading"]["revision"] == data["performance"]["revision"]
          == data["knowledge"]["revision"] == data["lexicon"]["revision"], "书库版本不一致")
    claims = data["claims"]
    check(claims["claims"] == len(catalog.claims) and claims["anchors"] == len(catalog.anchors)
          and claims["checked"] == sum(len(a["locations"]) for a in catalog.anchors.values()),
          "命题引文未完整复验")
    searches = data["localSearch"]["queries"]
    time_queries = [q for q in searches if q["query"] in {"社会必要劳动时间", "社會必要勞動時間"}]
    check(len(searches) == 6 and all(q["mode"] == "hybrid" for q in searches)
          and len(time_queries) == 2 and all(q["hits"][0]["doc"] == "t02-social-time" for q in time_queries),
          "混合检索或术语优先级")
    check(len(data["knowledge"]["reviews"]) == 36 and data["knowledge"]["graph"]["arrows"] == 103,
          "章节自测或图谱方向")
    samples = data["reading"]["samples"]
    check({s["doc"] for s in samples} == {"b02-1", "b02-2", "b02-3"} and
          all(s["initial"]["inView"] and s["returned"]["inView"] for s in samples), "三卷重开与查阅往返")
    for key, limit in {"cachedChapter":300,"concept":200,"find":200,"autosave":1000}.items():
        check(max(data["performance"]["timings"][key]) <= limit, key)
    check(all(x["passed"] and x["failed"] == x["skipped"] == 0 for x in data["tests"].values()),
          "存在未通过或跳过的自动测试")
    print(f'第一批核对通过 · {bundle.rsplit("/", 1)[-1]} · {len(entries)} 个概念 · '
          f'{loc["checked"]} 个引文链接 · {current["routes"]} 组阅读顺序 · {current["cases"]} 个案例')


def verify(reader: Path) -> None:
    current = reader / "第一批验收.json"
    data = json.loads((current if current.is_file() else reader / "验收数据.json").read_text(encoding="utf8"))
    dist = reader / "frontend" / "dist"
    expected = {item["path"]: item for item in data["assets"]}
    # The Reader launch instructions changed after the recorded browser runs.
    # Keep those results tied to the original bundle and pin the rebuilt files separately.
    expected_bundle = data.get("bundle")
    for update in data.get("assetUpdates", []):
        previous = update["replaces"]
        check(previous in expected, "构建更新缺少原始记录 " + previous)
        del expected[previous]
        check(update["path"] not in expected, "构建文件重名 " + update["path"])
        expected[update["path"]] = update
        if expected_bundle == "/" + previous:
            expected_bundle = "/" + update["path"]
    files = {p.relative_to(dist).as_posix(): p for p in dist.rglob("*") if p.is_file()}
    check(files.keys() == expected.keys(), "构建目录与验收清单的文件不一致")
    for path, file in files.items():
        item = expected[path]
        check(file.stat().st_size == item["bytes"] and hashlib.sha256(file.read_bytes()).hexdigest() == item["sha256"],
              "构建文件有变化 " + path)
    html = files["index.html"].read_text(encoding="utf8")
    entry = re.search(r'src="(/assets/index-[^"]+\.js)"', html)
    check(bool(entry), "找不到阅读器主脚本")
    bundle = entry[1]
    check(bundle[1:] in files and "ZHIMO_LOCAL_TOKEN" in html, "页面入口或会话标记不完整")
    if current.is_file():
        check(bundle == expected_bundle, "当前页面入口与构建清单不符")
        return verify_lexicon(reader, data, bundle)
    for name in ("claims", "zoom", "localSearch", "localModel", "queryCancellation", "shutdown", "stress", "knowledge"):
        evidence = data[name]
        check(evidence["bundle"] == bundle, "版本不一致 " + name)
        check(not evidence.get("errors") and evidence.get("passed", True), "检查记录有错误 " + name)
    catalog = data["catalog"]
    check(sum(catalog["types"].values()) == catalog["documents"] and catalog["identicalSet"], "目录计数不一致")
    check(catalog["plan"] == [21, 66, 12, 8] and catalog["topicGroups"] == [14, 18, 17, 17], "阅读顺序规模不一致")
    claims = data["claims"]
    candidates = claims["anchors"] + sum(len(a["candidates"]) - 1 for a in catalog["ambiguous"])
    check(candidates == claims["checked"] == 598 and not claims["failures"], "引文位置未全部通过")
    check(len(data["knowledge"]["reviews"]) == 36 and len(data["localSearch"]["queries"]) == 6, "专项样本数量不符")
    for sample in data["launch"]:
        check(sample["bundle"] == bundle and not sample["errors"] and len(set(sample["urls"])) == 1,
              "启动记录不一致")
        check(sample["coldMs"] <= 5000 and sample["recovered"]["doc"] == "ch04", "启动与续读")
    for key, limit in {"cachedChapter": 300, "concept": 200, "find": 200, "autosave": 1000}.items():
        values = data["metrics"][key]
        check(median(values["ms"]) == values["median"] and max(values["ms"]) == values["maximum"] <= limit, key)
    stress = data["stress"]
    stats = data["stressAnalysis"]
    samples = stress["samples"]
    check(stress["revision"] == catalog["revision"] == data["knowledge"]["revision"], "书库版本不符")
    check(stress["completed"] and len(samples) == 25 and samples[-1]["seconds"] >= 7200, "长测未完成")
    check(stress["steps"] == samples[-1]["step"] and stress["documents"] == ["b02-1", "b02-2", "b02-3"],
          "长测跨卷记录不完整")
    check(stats["integrity"] == "ok" and stats["saved"][stress["lastDoc"]]["block"] == stress["lastBlock"],
          "长测最后位置不一致")
    reopened = stats["reopened"]
    after = reopened["persistedAfter"]
    check(reopened["bundleSha256"] == expected[bundle[1:]]["sha256"] and reopened["matchesSavedCharacter"]
          and reopened["screen"]["fullyInPaper"] and reopened["screen"]["unobstructed"]
          and after["doc"] == stress["lastDoc"] and all(after[k] == v for k, v in stats["saved"][after["doc"]].items()),
          "长测数据库重开后的字符与位置")
    for metric, key in (("p95ms", "hourlyMedianP95ms"), ("jsMB", "hourlyMedianHeapMiB")):
        calculated = [median(s[metric] for s in group) for group in (samples[1:13], samples[13:])]
        check(calculated == stats[key], "长测分小时统计 " + metric)
    print(f"交付清单核对通过 · {bundle.rsplit('/', 1)[-1]} · {len(files)} 个文件 · "
          f"{candidates} 个引文位置 · {stress['steps']} 次滚动")


if __name__ == "__main__":
    verify(Path(__file__).resolve().parents[1])
