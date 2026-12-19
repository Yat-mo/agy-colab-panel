import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PANEL_HTML = fs.readFileSync(path.join(ROOT, 'sidecars/colab/index.html'), 'utf8');
const OVERVIEW = fs.readFileSync(path.join(ROOT, 'sidecars/colab/native-overview.mjs'), 'utf8');

// 回归：Antigravity 插件 webview 会静默吞掉 window.confirm（不弹窗、直接返回 false），
// 于是「官方 CLI 登录」的确认永远被判为取消，点了等于没反应。
test('panel never relies on host window.confirm dialogs', () => {
  for (const [label, source] of [['index.html', PANEL_HTML], ['native-overview.mjs', OVERVIEW]]) {
    assert.equal(
      /window\.confirm\s*\(/.test(source),
      false,
      `${label} must not call window.confirm; the plugin webview silently returns false`
    );
  }
});

test('panel ships its own confirm overlay and uses it for the cli-new guard', () => {
  assert.match(PANEL_HTML, /function panelConfirm\(/, 'panelConfirm helper missing');
  assert.match(PANEL_HTML, /id="confirmBackdrop"/, 'confirm overlay markup missing');
  assert.match(PANEL_HTML, /getElementById\('confirmOkBtn'\)/, 'confirm OK button not wired');
  assert.match(PANEL_HTML, /getElementById\('confirmCancelBtn'\)/, 'confirm cancel button not wired');

  const usages = PANEL_HTML.match(/await panelConfirm\(/g) || [];
  assert.equal(usages.length, 2, 'both cli-new confirmation call sites must await panelConfirm');

  // cli-new 只允许通过面板内确认后才带上 confirm_replace_cli。
  const cliNewGuards = PANEL_HTML.match(/mode === 'cli-new' && opts\.confirm_replace_cli !== true/g) || [];
  assert.equal(cliNewGuards.length, 1, 'guest login cli-new guard must stay in place');
  assert.equal(
    (PANEL_HTML.match(/payload\.confirm_replace_cli = true/g) || []).length,
    2,
    'cli-new must still require explicit confirm_replace_cli=true'
  );
});

test('pending cli-reauth offers a focus-Terminal action', () => {
  assert.match(PANEL_HTML, /id="focusTerminalBtn"/, 'focus Terminal button missing');
  assert.match(PANEL_HTML, /\/api\/auth\/focus-terminal/, 'panel must call the focus-terminal endpoint');
  assert.match(PANEL_HTML, /const cliPending = isCliReauthPending\(\);/, 'pending bar must track cli reauth');
  const main = fs.readFileSync(path.join(ROOT, 'sidecars/colab/main.mjs'), 'utf8');
  assert.match(main, /app\.api\('\/api\/auth\/focus-terminal'/, 'focus-terminal route not registered');
  assert.match(main, /'auth\.focus-terminal'\(\)/, 'focus-terminal handler missing');
});

test('overview login defers cli-new confirmation to the side panel', () => {
  assert.match(OVERVIEW, /Colab 算力面板」确认后再登录/, 'overview must redirect cli-new to the side panel');
  assert.equal(
    /callHost\('auth\.login',[\s\S]{0,200}cli-new/.test(OVERVIEW),
    true,
    'overview still logs in through auth.login for non cli-new flows'
  );
});
