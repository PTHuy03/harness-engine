import readline from 'node:readline';

function readLineFrom(rl, promptText = '') {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      rl.removeListener('close', onClose);
      rl.removeListener('SIGINT', onSigint);
    };
    const onClose = () => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve('');
      }
    };
    const onSigint = () => {
      if (!settled) {
        settled = true;
        cleanup();
        rl.output?.write?.('\n');
        reject(new Error('Setup cancelled by user'));
      }
    };
    rl.once('close', onClose);
    rl.once('SIGINT', onSigint);
    rl.question(promptText, answer => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve(answer);
      }
    });
  });
}

function createLineReader(input) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const queue = [];
  const waiters = [];
  let closed = false;

  rl.on('line', line => {
    if (waiters.length > 0) {
      const resolve = waiters.shift();
      resolve(line);
    } else {
      queue.push(line);
    }
  });
  rl.on('close', () => {
    closed = true;
    while (waiters.length > 0) {
      const resolve = waiters.shift();
      resolve('');
    }
  });

  return {
    nextLine() {
      if (queue.length > 0) return Promise.resolve(queue.shift());
      if (closed) return Promise.resolve('');
      return new Promise(resolve => waiters.push(resolve));
    },
    close() {
      rl.close();
    }
  };
}

const ANSI_CSI_REGEX = /\x1b\[[0-9;]*[A-Za-z]/g;

export function countTerminalRows(text, columns = 80) {
  const cols = Number.isInteger(columns) && columns > 0 ? columns : 80;
  const plain = String(text || '').replace(ANSI_CSI_REGEX, '');
  let width = 0;
  for (const ch of plain) {
    const code = ch.codePointAt(0);
    if (code === undefined) continue;
    if ((code >= 0x0300 && code <= 0x036f) || (code >= 0xfe20 && code <= 0xfe2f)) continue;
    const isWide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff01 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      code >= 0x1f300;
    width += isWide ? 2 : 1;
  }
  return Math.max(1, Math.ceil(width / cols));
}

export async function runWithProgress(output, label, fn, { isTty = false, intervalMs = 120 } = {}) {
  const startedAt = Date.now();
  if (!isTty) {
    output.write(`[..] ${label}\n`);
    const result = await fn();
    const elapsedMs = Date.now() - startedAt;
    output.write(`[ok] ${label} (${elapsedMs}ms)\n`);
    return result;
  }
  const frames = ['|', '/', '-', '\\'];
  let tick = 0;
  const renderSpinner = () => {
    const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
    const frame = frames[tick % frames.length];
    tick += 1;
    output.write(`\r\x1b[2K[${frame}] ${label} (${secs}s)`);
  };
  renderSpinner();
  const timer = setInterval(renderSpinner, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const result = await fn();
    clearInterval(timer);
    const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
    output.write(`\r\x1b[2K[ok] ${label} (${secs}s)\n`);
    return result;
  } catch (error) {
    clearInterval(timer);
    const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
    output.write(`\r\x1b[2K[fail] ${label} (${secs}s)\n`);
    throw error;
  }
}

function ttyCheckboxSelect({ input, output, title, choices, initialSelected, multiple }) {
  return new Promise((resolve, reject) => {
    const defaultCursor =
      !multiple && initialSelected.length > 0 && initialSelected[0] >= 0 && initialSelected[0] < choices.length
        ? initialSelected[0]
        : 0;
    let cursor = defaultCursor;
    const selected = new Set(initialSelected);
    if (!multiple && selected.size === 0 && choices.length > 0) {
      selected.add(0);
    }
    let renderedRows = 0;

    const render = () => {
      if (renderedRows > 0) {
        output.write(`\x1b[${renderedRows}A\r\x1b[J`);
      }
      const hint = multiple
        ? '  (Up/Down: move, Space: toggle, A: all, Enter: confirm)'
        : '  (Up/Down: move, Enter: select)';
      const lines = [title, hint];
      choices.forEach((choice, idx) => {
        const pointer = idx === cursor ? '>' : ' ';
        const box = multiple
          ? (selected.has(idx) ? '[x]' : '[ ]')
          : (idx === cursor ? '(*)' : '( )');
        const desc = choice.description ? ` - ${choice.description}` : '';
        lines.push(` ${pointer} ${box} ${choice.label}${desc}`);
      });
      const cols = Number.isInteger(output.columns) && output.columns > 0 ? output.columns : 80;
      renderedRows = lines.reduce((sum, line) => sum + countTerminalRows(line, cols), 0);
      output.write(`${lines.join('\n')}\n`);
    };

    const wasRaw = Boolean(input.isRaw);
    readline.emitKeypressEvents(input);
    if (typeof input.setRawMode === 'function') input.setRawMode(true);
    input.resume();

    const cleanup = () => {
      input.removeListener('keypress', onKeypress);
      if (typeof input.setRawMode === 'function') input.setRawMode(wasRaw);
    };

    const onKeypress = (str, key) => {
      if (key && key.ctrl && key.name === 'c') {
        cleanup();
        output.write('\n');
        reject(new Error('Setup cancelled by user'));
        return;
      }
      if (key?.name === 'up' || str === 'k') {
        cursor = (cursor - 1 + choices.length) % choices.length;
        render();
        return;
      }
      if (key?.name === 'down' || str === 'j') {
        cursor = (cursor + 1) % choices.length;
        render();
        return;
      }
      if (multiple && str === ' ') {
        if (selected.has(cursor)) selected.delete(cursor);
        else selected.add(cursor);
        render();
        return;
      }
      if (multiple && (str === 'a' || str === 'A')) {
        if (selected.size === choices.length) selected.clear();
        else choices.forEach((_, idx) => selected.add(idx));
        render();
        return;
      }
      if (key?.name === 'return' || key?.name === 'enter') {
        cleanup();
        if (!multiple) {
          const picked = choices[cursor];
          output.write(`  -> Selected: ${picked.label}\n`);
          resolve([picked.value]);
        } else {
          const picked = choices.filter((_, idx) => selected.has(idx));
          output.write(`  -> Selected: ${picked.length ? picked.map(c => c.label).join(', ') : '(none)'}\n`);
          resolve(picked.map(c => c.value));
        }
      }
    };

    input.on('keypress', onKeypress);
    render();
  });
}

export function createPrompter({ input = process.stdin, output = process.stdout, plain = false } = {}) {
  const useTty = !plain && Boolean(input?.isTTY) && Boolean(output?.isTTY);
  const reader = useTty ? null : createLineReader(input);

  const askRaw = async promptText => {
    if (!useTty) {
      output.write(promptText);
      return (await reader.nextLine()).trim();
    }
    const rl = readline.createInterface({ input, output });
    try {
      return (await readLineFrom(rl, promptText)).trim();
    } finally {
      rl.close();
    }
  };

  return {
    isTty: useTty,
    async textInput(question, defaultValue = '', { emptyHint = '' } = {}) {
      let suffix = '';
      if (defaultValue) suffix = ` [${defaultValue}] (Enter = keep)`;
      else if (emptyHint) suffix = ` (Enter = ${emptyHint})`;
      const answer = await askRaw(`${question}${suffix}: `);
      return answer === '' ? defaultValue : answer;
    },

    async confirm(question, defaultYes = true) {
      const hint = defaultYes ? 'Y/n' : 'y/N';
      while (true) {
        const answer = (await askRaw(`${question} [${hint}]: `)).toLowerCase();
        if (!answer) return defaultYes;
        if (['y', 'yes'].includes(answer)) return true;
        if (['n', 'no'].includes(answer)) return false;
        output.write('Please answer y or n.\n');
      }
    },

    async selectOne(question, choices, defaultValue = null) {
      if (!choices.length) throw new Error('selectOne requires at least one choice');
      const normalized = choices.map(c => (typeof c === 'string' ? { value: c, label: c } : c));
      const defaultIdx = Math.max(0, normalized.findIndex(c => c.value === defaultValue));
      if (useTty) {
        const [picked] = await ttyCheckboxSelect({
          input,
          output,
          title: question,
          choices: normalized,
          initialSelected: [defaultIdx],
          multiple: false
        });
        return picked;
      }
      output.write(`${question}\n`);
      normalized.forEach((choice, idx) => {
        const mark = idx === defaultIdx ? '*' : ' ';
        const desc = choice.description ? ` - ${choice.description}` : '';
        output.write(`  ${mark} ${idx + 1}. ${choice.label}${desc}\n`);
      });
      while (true) {
        const answer = await askRaw(`Choose 1-${normalized.length} [${defaultIdx + 1}]: `);
        if (!answer) return normalized[defaultIdx].value;
        if (/^\d+$/.test(answer)) {
          const num = Number.parseInt(answer, 10);
          if (num >= 1 && num <= normalized.length) return normalized[num - 1].value;
        }
        const byValue = normalized.find(c => c.value === answer);
        if (byValue) return byValue.value;
        output.write(`Invalid selection "${answer}". Enter a number between 1 and ${normalized.length}.\n`);
      }
    },

    async multiSelect(question, choices, defaultValues = [], { minSelected = 0 } = {}) {
      if (!choices.length) return [];
      const normalized = choices.map(c => (typeof c === 'string' ? { value: c, label: c } : c));
      const defaultIndices = new Set(
        normalized.map((c, idx) => (defaultValues.includes(c.value) ? idx : -1)).filter(idx => idx !== -1)
      );
      if (useTty) {
        while (true) {
          const picked = await ttyCheckboxSelect({
            input,
            output,
            title: question,
            choices: normalized,
            initialSelected: [...defaultIndices],
            multiple: true
          });
          if (picked.length >= minSelected) return picked;
          output.write(`Please select at least ${minSelected} item(s).\n`);
        }
      }
      output.write(`${question}\n`);
      normalized.forEach((choice, idx) => {
        const mark = defaultIndices.has(idx) ? '[x]' : '[ ]';
        const desc = choice.description ? ` - ${choice.description}` : '';
        output.write(`  ${mark} ${idx + 1}. ${choice.label}${desc}\n`);
      });
      const defaultDisplay = defaultIndices.size
        ? [...defaultIndices].map(i => i + 1).join(',')
        : 'none';
      while (true) {
        const answer = await askRaw(`Select comma-separated numbers, "all", or "none" [${defaultDisplay}]: `);
        let selected;
        if (!answer) {
          selected = normalized.filter((_, idx) => defaultIndices.has(idx)).map(c => c.value);
        } else if (answer.toLowerCase() === 'all') {
          selected = normalized.map(c => c.value);
        } else if (answer.toLowerCase() === 'none') {
          selected = [];
        } else {
          const tokens = answer.split(',').map(s => s.trim()).filter(Boolean);
          const pickedIndices = [];
          let valid = tokens.length > 0;
          for (const tok of tokens) {
            if (!/^\d+$/.test(tok)) { valid = false; break; }
            const n = Number.parseInt(tok, 10);
            if (n < 1 || n > normalized.length) { valid = false; break; }
            if (!pickedIndices.includes(n - 1)) pickedIndices.push(n - 1);
          }
          if (!valid) {
            output.write(`Invalid input "${answer}". Use comma-separated numbers 1-${normalized.length}, "all", or "none".\n`);
            continue;
          }
          selected = pickedIndices.map(idx => normalized[idx].value);
        }
        if (selected.length < minSelected) {
          output.write(`Please select at least ${minSelected} item(s).\n`);
          continue;
        }
        return selected;
      }
    },

    close() {
      if (reader) reader.close();
    }
  };
}
