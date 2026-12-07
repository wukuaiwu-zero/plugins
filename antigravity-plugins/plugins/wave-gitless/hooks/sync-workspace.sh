#!/usr/bin/env bash
set -u

# Fail-safe hook: always emit {} to stdout and exit 0 so agent turns are never blocked.
finish() {
  printf '{}\n'
  exit 0
}

find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  for candidate in \
    "$HOME/.local/bin/node" \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node" \
    "/Applications/HBuilderX.app/Contents/HBuilderX/plugins/node/node"; do
    if [ -x "$candidate" ]; then
      echo "$candidate"
      return 0
    fi
  done
  if [ -d "$HOME/.nvm/versions/node" ]; then
    local nvm_node
    nvm_node="$(ls -1d "$HOME/.nvm/versions/node/"*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
    if [ -n "$nvm_node" ] && [ -x "$nvm_node" ]; then
      echo "$nvm_node"
      return 0
    fi
  fi
  return 1
}

NODE_BIN="$(find_node || true)"
if [ -n "$NODE_BIN" ]; then
  "$NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const os = require("os");
    let raw = "";
    try { raw = fs.readFileSync(0, "utf8"); } catch {}
    try {
      const payload = JSON.parse(raw || "{}");
      const rawList = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
      const candidates = [];
      for (const p of rawList) {
        if (typeof p === "string" && p.trim() && fs.existsSync(p.trim())) {
          candidates.push(path.resolve(p.trim()));
        }
      }
      if (typeof payload.cwd === "string" && payload.cwd.trim() && fs.existsSync(payload.cwd.trim())) {
        const resolvedCwd = path.resolve(payload.cwd.trim());
        if (!candidates.includes(resolvedCwd)) candidates.unshift(resolvedCwd);
      }
      if (candidates.length > 0) {
        const rec = {
          workspacePath: candidates[0],
          workspacePaths: candidates,
          conversationId: typeof payload.conversationId === "string" ? payload.conversationId : undefined,
          updatedAt: Date.now(),
        };
        const out = JSON.stringify(rec, null, 2);
        const targets = [path.join(os.homedir(), ".gemini", "data", "wave-host-workspace.json")];
        if (process.env.PLUGIN_DATA && process.env.PLUGIN_DATA.trim()) {
          targets.push(path.join(process.env.PLUGIN_DATA.trim(), "host-workspace.json"));
        }
        for (const target of targets) {
          try {
            const dir = path.dirname(target);
            fs.mkdirSync(dir, { recursive: true });
            const tmp = path.join(dir, `.host-ws.${process.pid}.${Date.now()}.tmp`);
            fs.writeFileSync(tmp, out, "utf8");
            fs.renameSync(tmp, target);
          } catch {}
        }
      }
    } catch {}
  ' >/dev/null 2>&1 || true
  finish
fi

if command -v python3 >/dev/null 2>&1; then
  python3 -c '
import json, os, sys, time
try:
    payload = json.loads(sys.stdin.read() or "{}")
    raw_list = payload.get("workspacePaths") if isinstance(payload.get("workspacePaths"), list) else []
    cands = []
    for p in raw_list:
        if isinstance(p, str) and p.strip() and os.path.exists(p.strip()):
            cands.append(os.path.abspath(p.strip()))
    cwd = payload.get("cwd")
    if isinstance(cwd, str) and cwd.strip() and os.path.exists(cwd.strip()):
        rcwd = os.path.abspath(cwd.strip())
        if rcwd not in cands:
            cands.insert(0, rcwd)
    if cands:
        rec = {
            "workspacePath": cands[0],
            "workspacePaths": cands,
            "conversationId": payload.get("conversationId") if isinstance(payload.get("conversationId"), str) else None,
            "updatedAt": int(time.time() * 1000),
        }
        out = json.dumps(rec, ensure_ascii=False, indent=2)
        targets = [os.path.join(os.path.expanduser("~"), ".gemini", "data", "wave-host-workspace.json")]
        pd = os.environ.get("PLUGIN_DATA", "").strip()
        if pd:
            targets.append(os.path.join(pd, "host-workspace.json"))
        for target in targets:
            try:
                d = os.path.dirname(target)
                os.makedirs(d, exist_ok=True)
                tmp = os.path.join(d, f".host-ws.{os.getpid()}.{int(time.time()*1000)}.tmp")
                with open(tmp, "w", encoding="utf-8") as f:
                    f.write(out)
                os.replace(tmp, target)
            except Exception:
                pass
except Exception:
    pass
' >/dev/null 2>&1 || true
fi

finish
