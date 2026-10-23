"""Match retrieved arXiv metadata conservatively; never infer an arXiv ID.

Usage: python scripts/match_arxiv.py
The search checkpoint is produced by scripts/search_arxiv.mjs.
"""
from __future__ import annotations

import json
import re
import unicodedata
from datetime import date
from difflib import SequenceMatcher
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def normalized(text: str) -> str:
    return re.sub(r"[^a-z0-9]", "", unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode().lower())


def surnames(names: list[str], *, program: bool) -> set[str]:
    return {normalized(n.split(",")[0] if program and "," in n else n.split()[-1]) for n in names if n.strip()}


def match_papers(papers: list[dict], entries: list[dict]) -> tuple[dict, list[dict]]:
    unique = {e["url"]: e for e in entries if re.fullmatch(r"https://arxiv\.org/abs/\d{4}\.\d{4,5}", e.get("url", ""))}
    indexed = [(normalized(e["title"]), e) for e in unique.values()]
    matches, review = {}, []
    for p in papers:
        title = normalized(p["title"])
        authors = surnames([a["name"] for a in p["authors"]], program=True)
        candidates = []
        for other, e in indexed:
            if abs(len(title) - len(other)) > max(len(title), len(other)) * .2:
                continue
            if title == other:
                score = 1.0
            else:
                comparison = SequenceMatcher(None, title, other)
                if comparison.quick_ratio() < .88:
                    continue
                score = comparison.ratio()
            if score < .88:
                continue
            overlap = authors & surnames(e["authors"], program=False)
            candidates.append((score, len(overlap), e))
        candidates.sort(key=lambda x: (x[0], x[1], x[2].get("published", "")), reverse=True)
        if not candidates:
            continue
        score, common, e = candidates[0]
        # Exact titles still require an author match; minor title edits require
        # stronger evidence and no competing near-equivalent candidate.
        ambiguous = any(
            other_score >= score - .015 and (
                normalized(other["title"]) != normalized(e["title"]) or
                {normalized(a) for a in other["authors"]} != {normalized(a) for a in e["authors"]}
            ) for other_score, _, other in candidates[1:]
        )
        prefix_or_suffix = title in normalized(e["title"]) or normalized(e["title"]) in title
        strong_authors = common >= min(2, len(authors))
        if common and not ambiguous and (score == 1 or (score >= .96 and strong_authors) or (prefix_or_suffix and strong_authors and common >= 2)):
            matches[p["id"]] = {"program_title": p["title"], "arxiv_title": e["title"], "url": e["url"], "authors": e["authors"], "title_similarity": round(score, 6), "shared_author_surnames": common, "method": "normalized-title-and-authors" if score == 1 else "near-title-and-authors"}
        else:
            review.append({"id": p["id"], "title": p["title"], "candidate": e, "score": score, "shared_authors": common, "ambiguous": ambiguous})
    return matches, review


if __name__ == "__main__":
    papers = json.loads((ROOT / "output/papers.json").read_text(encoding="utf-8"))["papers"]
    checkpoint = json.loads((ROOT / "arxiv-search-checkpoint.json").read_text(encoding="utf-8"))
    matches, review = match_papers(papers, checkpoint["entries"])
    reviewed_path = ROOT / "classification/arxiv_reviewed_matches.json"
    if reviewed_path.exists():
        reviewed = json.loads(reviewed_path.read_text(encoding="utf-8"))
        by_id = {p["id"]: p for p in papers}
        by_url = {e["url"]: e for e in checkpoint["entries"]}
        for paper_id, decision in reviewed.items():
            p = by_id.get(paper_id)
            e = by_url.get(decision["url"])
            if not p or not e or p["title"] != decision["program_title"] or e["title"] != decision["arxiv_title"]:
                continue
            common = surnames([a["name"] for a in p["authors"]], program=True) & surnames(e["authors"], program=False)
            if len(common) < 2:
                continue
            matches[paper_id] = {**decision, "authors": e["authors"], "shared_author_surnames": len(common), "method": "reviewed-title-variant-and-authors"}
        review = [r for r in review if r["id"] not in matches]
    result = {"checked_on": date.today().isoformat(), "source": "https://export.arxiv.org/api/query", "program_papers": len(papers), "linked_papers": len(matches), "matches": matches, "unlinked_ids": [p["id"] for p in papers if p["id"] not in matches]}
    (ROOT / "classification/arxiv_links.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (ROOT / "arxiv-review.json").write_text(json.dumps(review, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Linked {len(matches)}/{len(papers)}; review candidates: {len(review)}")
