#!/usr/bin/env python3
"""Mirror the custom U-Olga Marie champion into the web/PVP data copy.

The Unity project owns the custom GLB conversion pipeline. This script copies the
finished GLB and reuses Rin Tohsaka's webp portrait placeholders, then registers the
champion in the web roster/models/voices manifests used by the LAN PVP server.
"""
from __future__ import annotations

import json
import shutil
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
UNITY_ROOT = Path(r"C:/Projects/UnityProjects/VK_Unity")
CHAMPION_ID = 309001
DONOR_ID = 202002
SEASON1 = True


def load_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def write_compact_json(path: Path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")


def write_pretty_json(path: Path, value):
    text = json.dumps(value, ensure_ascii=False, indent=2)
    path.write_bytes((text.replace(chr(10), chr(13) + chr(10)) + chr(13) + chr(10)).encode("utf-8"))


def copy_assets():
    src_model = UNITY_ROOT / "GameData/models/309001.glb.bytes"
    dst_model = ROOT / "public/assets/models/309001.glb"
    if not src_model.exists():
        raise FileNotFoundError("run Unity tools/prepare_suozhang_glb.py first")
    dst_model.parent.mkdir(parents=True, exist_ok=True)
    if not dst_model.exists() or dst_model.read_bytes() != src_model.read_bytes():
        shutil.copyfile(src_model, dst_model)

    for folder in ["icons", "standings"]:
        src = ROOT / f"public/assets/{folder}/{DONOR_ID}.webp"
        dst = ROOT / f"public/assets/{folder}/{CHAMPION_ID}.webp"
        if not src.exists():
            raise FileNotFoundError(src)
        if not dst.exists() or dst.read_bytes() != src.read_bytes():
            shutil.copyfile(src, dst)


def custom_champion() -> dict:
    roster = load_json(UNITY_ROOT / "GameData/data/roster.json.bytes")
    champion = next((c for c in roster["characters"] if c["id"] == CHAMPION_ID), None)
    if champion is None:
        raise RuntimeError("309001 missing from the Unity roster; run Unity tools/add_u_olga_marie.py first")
    champion = json.loads(json.dumps(champion, ensure_ascii=False))
    champion["assets"]["icon"] = f"assets/icons/{CHAMPION_ID}.webp"
    champion["assets"]["standing"] = f"assets/standings/{CHAMPION_ID}.webp"
    return champion


def patch_roster():
    path = ROOT / "public/data/roster.json"
    roster = load_json(path)
    champion = custom_champion()
    characters = roster["characters"]
    if any(c["id"] == CHAMPION_ID for c in characters):
        characters[:] = [champion if c["id"] == CHAMPION_ID else c for c in characters]
        action = "updated"
    else:
        characters.append(champion)
        action = "added"
    season = roster["seasons"]["season1"]
    if SEASON1 and CHAMPION_ID not in season:
        season.append(CHAMPION_ID)
    if not SEASON1 and CHAMPION_ID in season:
        season.remove(CHAMPION_ID)
    roster["generatedAt"] = datetime.now().isoformat(timespec="seconds")
    write_compact_json(path, roster)
    return action


def patch_models():
    path = ROOT / "public/data/models.json"
    manifest = load_json(path)
    glb = ROOT / "public/assets/models/309001.glb"
    animations = [
        "MO_UOlgaMarie@win_loop", "MO_UOlgaMarie@win", "MO_UOlgaMarie@home_loop",
        "MO_UOlgaMarie@burst", "MO_UOlgaMarie@home_start", "MO_UOlgaMarie@damage",
        "MO_UOlgaMarie@attack", "MO_UOlgaMarie@down", "MO_UOlgaMarie@auto1",
        "MO_UOlgaMarie@skill", "MO_UOlgaMarie@auto2", "MO_UOlgaMarie@run_start",
        "MO_UOlgaMarie@run_loop", "MO_UOlgaMarie@wait", "MO_UOlgaMarie@run_end",
    ]
    manifest["models"][str(CHAMPION_ID)] = {
        "id": CHAMPION_ID,
        "file": f"assets/models/{CHAMPION_ID}.glb",
        "status": "exported",
        "exactAnimation": False,
        "animations": animations,
        "animationCount": len(animations),
        "nodes": 72,
        "skins": 1,
        "meshes": 1,
        "materials": 1,
        "size": glb.stat().st_size,
    }
    if isinstance(manifest.get("missing"), list) and CHAMPION_ID in manifest["missing"]:
        manifest["missing"].remove(CHAMPION_ID)
    write_pretty_json(path, manifest)


def patch_voices():
    path = ROOT / "public/data/voices.json"
    voices = load_json(path)
    clips = voices.get("clips") or ["join", "hit_1", "hit_2", "skill_1", "skill_2", "win"]
    donor = voices["voices"].get(str(DONOR_ID))
    if not donor:
        raise RuntimeError("Rin voice donor entry is missing")
    voices["voices"][str(CHAMPION_ID)] = {clip: donor[clip] for clip in clips if clip in donor}
    if isinstance(voices.get("missingCharacters"), list) and CHAMPION_ID in voices["missingCharacters"]:
        voices["missingCharacters"].remove(CHAMPION_ID)
    write_pretty_json(path, voices)


def patch_pool_groups():
    path = ROOT / "src/game/poolGroups.ts"
    text = path.read_text(encoding="utf-8")
    if "奥尔加玛丽" in text:
        return False
    old = '"间桐樱", "Berserker", "梦幻召唤"])) return "collab_fate";'
    new = '"间桐樱", "Berserker", "梦幻召唤", "奥尔加玛丽", "所长"])) return "collab_fate";'
    if old not in text:
        raise RuntimeError("Fate collab keyword line not found")
    path.write_text(text.replace(old, new), encoding="utf-8")
    return True


def main():
    copy_assets()
    action = patch_roster()
    patch_models()
    patch_voices()
    pool_changed = patch_pool_groups()
    print(json.dumps({
        "champion": action,
        "id": CHAMPION_ID,
        "season1": SEASON1,
        "poolGroupsChanged": pool_changed,
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
