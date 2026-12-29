'use strict';

// This function runs in the sandboxed, noninteractive desktop indicator.
// Labels are plain text. No model-generated markup, styles or script.
function renderGuidance(mark) {
  const marker = document.getElementById('guide-target');
  const line = document.getElementById('guide-arrow');
  const note = document.getElementById('guide-note');
  const clear = () => {
    marker.hidden = line.hidden = note.hidden = true;
    note.textContent = '';
  };
  clearTimeout(window.guideTimer);
  clear();
  if (!mark) return;
  const { shape, x, y, x2, y2, label } = mark;
  const px = x * innerWidth / 1000;
  const py = y * innerHeight / 1000;
  const endX = x2 * innerWidth / 1000;
  const endY = y2 * innerHeight / 1000;
  const box = shape === 'box';
  const arrow = shape === 'arrow';
  const cx = box ? (px + endX) / 2 : arrow ? endX : px;
  const cy = box ? (py + endY) / 2 : arrow ? endY : py;
  const width = box ? Math.max(20, Math.abs(endX - px)) : 34;
  const height = box ? Math.max(20, Math.abs(endY - py)) : 34;
  Object.assign(marker.style, {
    left: cx + 'px', top: cy + 'px', width: width + 'px', height: height + 'px',
    borderRadius: box ? '9px' : '50%',
  });
  marker.dataset.shape = shape;
  marker.hidden = false;
  if (arrow) {
    const angle = Math.atan2(endY - py, endX - px);
    Object.assign(line.style, {
      left: px + 'px', top: py + 'px',
      width: Math.max(1, Math.hypot(endX - px, endY - py) - 29) + 'px',
      transform: 'rotate(' + angle + 'rad)',
    });
    line.hidden = false;
  }
  if (label) {
    note.textContent = label;
    note.hidden = false;
    const w = note.offsetWidth;
    const h = note.offsetHeight;
    const below = cy + height / 2 + 14;
    const top = below + h < innerHeight - 10 ? below : cy - height / 2 - h - 14;
    note.style.left = Math.max(10, Math.min(cx - w / 2, innerWidth - w - 10)) + 'px';
    note.style.top = Math.max(10, Math.min(top, innerHeight - h - 10)) + 'px';
  }
  window.guideTimer = setTimeout(clear, 12000);
}

function renderMark(overlay, step) {
  if (!overlay || overlay.isDestroyed() || !overlay.isVisible()) throw Error('The guidance overlay is unavailable.');
  let mark = null;
  if (step) {
    const shape = ['arrow', 'box', 'note'].includes(step.shape) ? step.shape : 'ring';
    const { x, y, x2 = x, y2 = y } = step;
    if (![x, y, x2, y2].every(value => Number.isInteger(value) && value >= 0 && value <= 1000)) throw Error('Invalid guidance target.');
    const label = typeof step.label === 'string' ? step.label.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 140) : '';
    mark = { shape, x, y, x2, y2, label };
  }
  return overlay.webContents.executeJavaScript('(' + renderGuidance.toString() + ')(' + JSON.stringify(mark) + ')');
}

module.exports = { renderMark };
