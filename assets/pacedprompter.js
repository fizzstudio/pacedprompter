const btnStart = document.getElementById('start');
const btnPause = document.getElementById('pause');
const btnReset = document.getElementById('reset');
const btnLoad = document.getElementById('load');
const input = document.getElementById('input');
const chkFollow = document.getElementById('follow');
const elScript = document.getElementById('script');

// Timing UI
const PRE_HIGHLIGHT_SECONDS = 10;

// Smooth long-block autoscroll (progress-tied) + next-block “peek”
const AUTO_SCROLL_LONG_BLOCKS = true;
const ANCHOR_VIEWPORT_Y = 0.30;      // keep progress edge ~30% down viewport
const LONG_BLOCK_VH_MULT = 1.10;     // treat as long if box height > 1.10x viewport
const MAX_STEP_PX_PER_FRAME = 28;    // gentleness cap
const NEXT_PEEK_VIEWPORT_Y = 0.85;   // allow next block top to drift into view at ~85% vh

let sections = [];
let running = false;
let t0 = 0;
let pausedAt = 0;

let rafId = null;
let lastFollowIdx = -1;

// For smooth scroll pacing
let lastTickElapsed = null;

function parseTime(s) {
  const m = s.trim().match(/^(\d+):(\d\d)$/);
  if (!m) return null;
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}

function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}

function fmtCountdown(sec) {
  sec = Math.max(0, Math.ceil(sec));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

function parseScript(text) {
  const lines = text.replace(/\r/g, '').split('\n');
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i].trim();
    const hdr = line.match(/^\[(\d+:\d\d)\s*-\s*(\d+:\d\d)\]\s*(.+)$/);
    if (!hdr) { i++; continue; }

    const start = parseTime(hdr[1]);
    const end = parseTime(hdr[2]);
    const title = hdr[3].trim();
    i++;

    const body = [];
    while (i < lines.length && !lines[i].trim().match(/^\[(\d+:\d\d)\s*-\s*(\d+:\d\d)\]/)) {
      body.push(lines[i]);
      i++;
    }

    if (start == null || end == null || end <= start) continue;
    out.push({ start, end, title, text: body.join('\n') });
  }

  out.sort((a, b) => a.start - b.start);
  return out;
}

// ---- Simple teleprompter markdown renderer ----

function applyInlineFormatting(text) {
  // Hard line breaks: trailing "\\" means <br>
  const HARD_BR = "__HARD_BR__";
  text = text.replace(/\\\\\s*$/g, HARD_BR);

  // Escape HTML
  text = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  // Highlight: ==text==
  text = text.replace(/==(.+?)==/g, "<mark>$1</mark>");

  // Bold: **text**
  text = text.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");

  // Italic: *text*
  text = text.replace(/\*(.+?)\*/g, "<em>$1</em>");

  // Stage directions: ((pause)) → (pause) styled
  text = text.replace(/\(\((.+?)\)\)/g, '<span class="aside">($1)</span>');

  // Restore hard line break
  text = text.split(HARD_BR).join("<br>");

  return text;
}

function renderSimpleMarkdown(container, rawText) {
  container.innerHTML = '';

  const t = (rawText ?? '').trim();
  if (!t) return;

  const lines = t.split('\n');
  let i = 0;

  let currentList = null;
  let currentListType = null; // 'ul' | 'ol'

  function closeList() {
    if (currentList) {
      container.appendChild(currentList);
      currentList = null;
      currentListType = null;
    }
  }

  function nextNonEmptyLine(from) {
    for (let j = from; j < lines.length; j++) {
      const s = lines[j].trim();
      if (s) return s;
    }
    return null;
  }

  function startList(type) {
    if (currentList && currentListType === type) return;
    closeList();
    currentList = document.createElement(type);
    currentListType = type;
  }

  function appendParagraphFromLines(lineArr, parentEl) {
    const htmlParts = lineArr.map(l => applyInlineFormatting(l.trim()));
    const p = document.createElement('p');
    p.innerHTML = htmlParts.join(' ');
    parentEl.appendChild(p);
  }

  while (i < lines.length) {
    const trimmed = lines[i].trim();

    // Blank line
    if (!trimmed) {
      const next = nextNonEmptyLine(i + 1);

      // Keep list open across blank lines if next continues same list type
      if (currentList && next) {
        const isBullet = /^[-*]\s+/.test(next);
        const isNumber = /^\d+\.\s+/.test(next);
        if ((currentListType === 'ul' && isBullet) || (currentListType === 'ol' && isNumber)) {
          i++;
          continue;
        }
      }

      closeList();
      i++;
      continue;
    }

    // Blockquote (allow blank lines within quote only if quote continues)
    if (trimmed.startsWith('> ')) {
      closeList();

      const block = document.createElement('blockquote');
      let paraLines = [];

      while (i < lines.length) {
        const s = lines[i].trim();

        if (!s) {
          const next = nextNonEmptyLine(i + 1);
          if (next && next.startsWith('> ')) {
            if (paraLines.length) {
              appendParagraphFromLines(paraLines, block);
              paraLines = [];
            }
            i++;
            continue;
          }
          break;
        }

        if (!s.startsWith('> ')) break;

        paraLines.push(s.slice(2));
        i++;
      }

      if (paraLines.length) appendParagraphFromLines(paraLines, block);
      container.appendChild(block);
      continue;
    }

    // Bullet list
    const bulletMatch = trimmed.match(/^[-*]\s+(.*)$/);
    if (bulletMatch) {
      startList('ul');

      const li = document.createElement('li');
      li.innerHTML = applyInlineFormatting(bulletMatch[1]);
      currentList.appendChild(li);

      i++;
      continue;
    }

    // Numbered list
    const numberMatch = trimmed.match(/^\d+\.\s+(.*)$/);
    if (numberMatch) {
      startList('ol');

      const li = document.createElement('li');
      li.innerHTML = applyInlineFormatting(numberMatch[1]);
      currentList.appendChild(li);

      i++;
      continue;
    }

    // Normal paragraph: gather consecutive plain lines
    closeList();

    const paraLines = [];
    while (i < lines.length) {
      const s = lines[i].trim();
      if (!s) break;
      if (s.startsWith('> ')) break;
      if (/^[-*]\s+/.test(s)) break;
      if (/^\d+\.\s+/.test(s)) break;

      paraLines.push(s);
      i++;
    }

    const p = document.createElement('p');
    p.innerHTML = paraLines.map(l => applyInlineFormatting(l)).join(' ');
    container.appendChild(p);
  }

  closeList();
}

// ---- DOM rendering ----

function render() {
  elScript.innerHTML = '';
  sections.forEach((s, idx) => {
    const section = document.createElement('div');
    section.className = 'section';
    section.dataset.idx = String(idx);
    section.dataset.start = String(s.start);
    section.dataset.end = String(s.end);
    section.id = `block-${idx}`; // anchor on whole block

    const box = document.createElement('div');
    box.className = 'box';
    box.style.setProperty('--progress', '0');

    const tag = document.createElement('div');
    tag.className = 'tag';
    tag.textContent = `[${fmtTime(s.start)}–${fmtTime(s.end)}] ${s.title}`;

    const content = document.createElement('div');
    content.className = 'content';
    renderSimpleMarkdown(content, s.text);

    const badgeNow = document.createElement('div');
    badgeNow.className = 'badge';
    badgeNow.dataset.kind = 'now';

    const badgeNext = document.createElement('div');
    badgeNext.className = 'badge light';
    badgeNext.dataset.kind = 'next';

    box.appendChild(tag);
    box.appendChild(content);
    box.appendChild(badgeNow);
    box.appendChild(badgeNext);

    section.appendChild(box);
    elScript.appendChild(section);
  });
}

// ---- Timing + scroll logic ----

function currentElapsed() {
  if (!running) return pausedAt;
  return (performance.now() - t0) / 1000;
}

function pickActiveIndexByTime(elapsed) {
  if (sections.length === 0) return -1;

  for (let i = 0; i < sections.length; i++) {
    if (elapsed >= sections[i].start && elapsed < sections[i].end) return i;
  }
  if (elapsed < sections[0].start) return -1;
  if (elapsed >= sections[sections.length - 1].end) return sections.length - 1;
  for (let i = sections.length - 1; i >= 0; i--) {
    if (elapsed >= sections[i].end) return i;
  }
  return -1;
}

function pickNextIndex(elapsed) {
  if (sections.length === 0) return -1;
  for (let i = 0; i < sections.length; i++) {
    if (sections[i].start > elapsed) return i;
  }
  return -1;
}

function clearState(nodes) {
  nodes.forEach(n => {
    n.classList.remove('current', 'upnextSoon', 'upnextCountdown');

    const box = n.querySelector('.box');
    if (box) box.style.setProperty('--progress', '0');

    const now = n.querySelector('.badge[data-kind="now"]');
    const nxt = n.querySelector('.badge[data-kind="next"]');
    if (now) { now.classList.remove('show'); now.textContent = ''; }
    if (nxt) { nxt.classList.remove('show'); nxt.textContent = ''; }
  });
}

function smoothAutoScrollLongBlock(activeSectionNode, progress01, durationSec, dtSec) {
  if (!AUTO_SCROLL_LONG_BLOCKS) return;
  if (!activeSectionNode) return;
  if (!dtSec || dtSec <= 0) return;

  const box = activeSectionNode.querySelector('.box');
  if (!box) return;

  const vh = window.innerHeight;
  const rect = box.getBoundingClientRect();
  const boxHeight = rect.height;

  if (boxHeight < vh * LONG_BLOCK_VH_MULT) return;
  if (progress01 < ANCHOR_VIEWPORT_Y) return;

  // Ideal scroll: keep progress edge at anchor
  const boxTopDoc = window.scrollY + rect.top;
  const edgeDoc = boxTopDoc + (progress01 * boxHeight);
  const idealScrollY = edgeDoc - (ANCHOR_VIEWPORT_Y * vh);

  const boxBottomDoc = boxTopDoc + boxHeight;
  const minScrollY = boxTopDoc;

  // Base clamp: box bottom aligned to viewport bottom
  let maxScrollY = boxBottomDoc - vh;

  // Extend clamp to allow peeking next block into view
  const nextSection = activeSectionNode.nextElementSibling;
  if (nextSection && nextSection.classList && nextSection.classList.contains('section')) {
    const nextTopDoc = window.scrollY + nextSection.getBoundingClientRect().top;
    const peekMax = nextTopDoc - (NEXT_PEEK_VIEWPORT_Y * vh);
    maxScrollY = Math.max(maxScrollY, peekMax);
  }

  // Clamp to document bottom
  const docMax = Math.max(0, document.documentElement.scrollHeight - vh);
  maxScrollY = Math.min(maxScrollY, docMax);

  const targetScrollY = clamp(idealScrollY, minScrollY, Math.max(minScrollY, maxScrollY));

  const currentY = window.scrollY;
  const delta = targetScrollY - currentY;

  // Pace: progress edge moves at ~boxHeight / durationSec pixels per second
  const pxPerSec = boxHeight / Math.max(0.001, durationSec);
  let maxStep = pxPerSec * dtSec;
  maxStep = Math.min(maxStep, MAX_STEP_PX_PER_FRAME);

  const step = clamp(delta, -maxStep, maxStep);
  if (Math.abs(step) < 0.5) return;

  window.scrollTo({ top: currentY + step, behavior: 'auto' });
}

function update(elapsed, dtSec) {
  const nodes = Array.from(document.querySelectorAll('.section'));
  clearState(nodes);

  const activeIdx = pickActiveIndexByTime(elapsed);
  const nextIdx = pickNextIndex(elapsed);

  if (activeIdx >= 0 && activeIdx < nodes.length) {
    const activeNode = nodes[activeIdx];
    activeNode.classList.add('current');

    const s = sections[activeIdx];
    const duration = Math.max(0.001, (s.end - s.start));
    const progress01 = clamp((elapsed - s.start) / duration, 0, 1);

    const box = activeNode.querySelector('.box');
    if (box) box.style.setProperty('--progress', String(progress01));

    const badgeNow = activeNode.querySelector('.badge[data-kind="now"]');
    if (badgeNow) {
      badgeNow.textContent = fmtTime(elapsed);
      badgeNow.classList.add('show');
    }

    smoothAutoScrollLongBlock(activeNode, progress01, duration, dtSec);

    // Follow only while running, only on block change
    if (running && chkFollow.checked && activeIdx !== lastFollowIdx) {
      activeNode.scrollIntoView({ behavior: 'smooth', block: 'start' });
      lastFollowIdx = activeIdx;
    }
  }

  if (nextIdx >= 0 && nextIdx < nodes.length) {
    const startsIn = sections[nextIdx].start - elapsed;
    if (startsIn <= PRE_HIGHLIGHT_SECONDS) {
      const node = nodes[nextIdx];
      node.classList.add('upnextSoon', 'upnextCountdown');

      const badgeNext = node.querySelector('.badge[data-kind="next"]');
      if (badgeNext) {
        badgeNext.textContent = `Next in ${fmtCountdown(startsIn)}`;
        badgeNext.classList.add('show');
      }
    }
  }
}

function tick() {
  const elapsed = currentElapsed();

  let dtSec = 0;
  if (lastTickElapsed != null) dtSec = Math.max(0, elapsed - lastTickElapsed);
  if (lastTickElapsed == null) dtSec = 0; // prevent first-frame autoscroll jump

  update(elapsed, dtSec);

  lastTickElapsed = elapsed;
  rafId = requestAnimationFrame(tick);
}

function startLoop() {
  if (rafId != null) return;
  lastTickElapsed = null;
  rafId = requestAnimationFrame(tick);
}

function stopLoop() {
  if (rafId == null) return;
  cancelAnimationFrame(rafId);
  rafId = null;
  lastTickElapsed = null;
}

function setButtons() {
  btnStart.disabled = running;
  btnPause.disabled = !running;
}

// ---- UI handlers ----

btnLoad.addEventListener('click', () => {
  sections = parseScript(input.value);
  render();
  lastFollowIdx = -1;
  update(0, 0);
});

btnStart.addEventListener('click', () => {
  if (running) return;
  running = true;
  t0 = performance.now() - pausedAt * 1000;
  setButtons();
  startLoop();
});

btnPause.addEventListener('click', () => {
  if (!running) return;
  pausedAt = currentElapsed();
  running = false;
  setButtons();
  stopLoop(); // freezes scroll and timer state; no jumping
});

btnReset.addEventListener('click', () => {
  running = false;
  pausedAt = 0;
  lastFollowIdx = -1;
  setButtons();
  stopLoop();
  update(0, 0);
});

// Initial load
sections = parseScript(input.value);
render();
setButtons();
update(0, 0);
