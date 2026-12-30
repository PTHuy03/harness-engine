import readline from 'node:readline';

function readLineFrom(rl) {
  return new Promise(resolve => {
    let settled = false;
    const onClose = () => {
      if (!settled) {
        settled = true;
        resolve('');
      }
    };
    rl.once('close', onClose);
    rl.question('', answer => {
      if (!settled) {
        settled = true;
        rl.removeListener('close', onClose);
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

function ttyCheckboxSelect({ input, output, title, choices, initialSelected, multiple }) {
  return new Promise(resolve => {
    let cursor = 0;
    const selected = new Set(initialSelected);
    if (!multiple && selected.size === 0 && choices.length > 0) {
      selected.add(0);
    }
    let renderedLines = 0;

    const render = () => {
      if (renderedLines > 0) {
        output.write(`\x1b[${renderedLines}A\r\x1b[J`);
      }
      const lines = [
        `${title} ${multiple ? '(Up/Down: move, Space: toggle, A: all, Enter: confirm)' : '(Up/Down: move, Enter: select)'}`
      ];
      choices.forEach((choice, idx) => {
        const pointer = idx === cursor ? '>' : ' ';
        const box = multiple
          ? (selected.has(idx) ? '[x]' : '[ ]')
          : (idx === cursor ? '(*)' : '( )');
        const desc = choice.description ? ` - ${choice.description}` : '';
        lines.push(` ${pointer} ${box} ${choice.label}${desc}`);
      });
      output.write(`${lines.join('\n')}\n`);
      renderedLines = lines.length;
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
        throw new Error('Setup cancelled by user');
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
          resolve([choices[cursor].value]);
        } else {
          resolve(choices.filter((_, idx) => selected.has(idx)).map(c => c.value));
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
    output.write(promptText);
    if (!useTty) return (await reader.nextLine()).trim();
    const rl = readline.createInterface({ input, output });
    try {
      return (await readLineFrom(rl)).trim();
    } finally {
      rl.close();
    }
  };

  return {
    async textInput(question, defaultValue = '') {
      const suffix = defaultValue ? ` [${defaultValue}]` : '';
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
