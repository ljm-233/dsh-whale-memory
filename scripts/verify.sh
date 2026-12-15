#!/usr/bin/env bash
# Run from any directory. Exit 0: all passed; 1: failed; 2: incomplete.
set -u
cd "$(dirname "$0")/.." || exit 1
fail=0
incomplete=0
say() { printf '%s\n' "$*"; }
run_test() {
  case "${1##*/}" in
    # The package test uses the npm CLI path supplied by npm itself.
    test-package-settings-guide.mjs) npm run --silent test:package ;;
    *) node "$1" ;;
  esac
}

say "── 1/3 源码加载 ──"
if node -e "import('./lib/index.mjs')" 2>/dev/null; then
  say "  OK  lib/index.mjs 能导入"
else
  say "  FAIL lib/index.mjs 导入失败"; fail=1
fi

say "── 2/3 端点与 selfcheck ──"
# Avoid inheriting a caller's errexit; keep all three sections in the report.
if node scripts/verify-endpoints.mjs; then
  :
else
  case "$?" in
    2) incomplete=1 ;;
    *) fail=1 ;;
  esac
fi

say "── 3/3 测试 ──"
pass=0; bad=0; skipped=0
for t in tests/test-*.mjs; do
  name=${t##*/}
  case "${name}" in
    test-dsh-host.mjs|test-dsh-turn-durability.mjs|test-dsh-web-compaction-handover.mjs|test-dsh-web-diary-revocation.mjs)
      if [ -z "${WHALE_DSH_BIN:-}" ]; then
        say "  SKIP ${name}（缺 WHALE_DSH_BIN）"
        skipped=$((skipped+1))
        continue
      fi
      ;;
  esac
  if run_test "$t" >/dev/null 2>&1; then
    pass=$((pass+1))
  else
    say "  FAIL ${name}"
    case "${name}" in
      test-dsh-web-compaction-handover.mjs|test-dsh-web-diary-revocation.mjs)
        say "    若测试浏览器未准备，请按 INSTALL.md 核对测试用 Playwright、Chromium 和 NODE_PATH。"
        ;;
    esac
    bad=$((bad+1))
  fi
done
say "  $pass 通过 / $bad 失败 / $skipped 未运行"
[ "$bad" -gt 0 ] && fail=1
[ "$skipped" -gt 0 ] && incomplete=1

say ""
if [ "$fail" -eq 1 ]; then say "有失败；请查看具体分项。"; exit 1; fi
if [ "$incomplete" -eq 1 ]; then say "已运行的检查无失败，但验收未完成。"; exit 2; fi
say "所有检查通过。"
