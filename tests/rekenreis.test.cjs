const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const profile = await mkdtemp(join(tmpdir(), 'rekenreis-test-'));
  const chrome = spawn(process.env.CHROME_BIN || 'google-chrome', [
    '--headless=new', '--disable-gpu', '--no-first-run',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'
  ], { stdio: 'ignore' });
  let spawnError;
  chrome.on('error', error => { spawnError = error; });
  let ws;

  try {
    let port;
    for (let i = 0; i < 100; i++) {
      if (spawnError) throw spawnError;
      if (chrome.exitCode !== null || chrome.signalCode !== null) {
        throw new Error(`Chrome exited: ${chrome.exitCode ?? chrome.signalCode}`);
      }
      try {
        port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0];
        break;
      } catch {
        await delay(100);
      }
    }
    assert.ok(port, 'Chrome did not start');
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    ws = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let id = 0;
    const pending = new Map();
    const exceptions = [];
    ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.method === 'Runtime.exceptionThrown') {
        exceptions.push(message.params.exceptionDetails.text);
      }
      if (!message.id || !pending.has(message.id)) return;
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const current = ++id;
      pending.set(current, { resolve, reject });
      ws.send(JSON.stringify({ id: current, method, params }));
    });
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      }
      return result.result.value;
    };
    const waitFor = async expression => {
      for (let i = 0; i < 100; i++) {
        if (await evaluate(expression).catch(() => false)) return;
        await delay(100);
      }
      throw new Error(`Timed out waiting for ${expression}`);
    };
    const playRound = async wrongCount => {
      const firstStory = await evaluate("missionStory.textContent");
      for (let i = 0; i < 10; i++) {
        const state = await evaluate(`(() => {
          const [table, multiplier] = question.textContent.match(/\\d+/g).map(Number);
          return { table, multiplier, options: [...answers.children].map(button => Number(button.textContent)),
            number: questionNumber.textContent, progress: progressLabel.textContent };
        })()`);
        assert.equal(state.number, `Som ${i + 1} van 10`);
        assert.equal(state.progress, `${i} / 10`);
        assert.equal(state.options.length, 4);
        assert.equal(new Set(state.options).size, 4);
        assert.equal(state.options.filter(value => value === state.table * state.multiplier).length, 1);
        if (i < wrongCount) {
          await evaluate("[...answers.children].find(button => Number(button.textContent) !== questions[current].answer).click()");
          assert.equal(await evaluate("questionNumber.textContent"), state.number);
          assert.equal(await evaluate("progressLabel.textContent"), state.progress);
          assert.match(await evaluate("feedback.textContent"), /Probeer nog eens/);
          await evaluate("hintButton.click()");
          assert.equal(await evaluate("hint.hidden"), false);
          assert.match(await evaluate("hint.textContent"), /groepje/);
        }
        await evaluate(`(() => {
          const button = [...answers.children].find(button => Number(button.textContent) === questions[current].answer);
          if (${i === 0}) button.focus();
          button.click();
        })()`);
        assert.equal(await evaluate("progressLabel.textContent"), `${i + 1} / 10`);
        assert.equal(await evaluate("[...answers.children].every(button => button.disabled)"), true);
        assert.equal(await evaluate("questionNumber.textContent"), state.number);
        assert.match(await evaluate("feedback.textContent"), /Juist!/);
        if (i === 2) assert.notEqual(await evaluate("missionStory.textContent"), firstStory);
        await waitFor(i === 9 ? "!resultCard.hidden" : `questionNumber.textContent === 'Som ${i + 2} van 10'`);
        if (i === 0) assert.equal(await evaluate("document.activeElement === answers.firstElementChild"), true);
      }
      assert.equal(await evaluate("resultCard.hidden"), false);
      assert.equal(await evaluate("questionCard.hidden"), true);
      assert.match(await evaluate("resultText.textContent"), new RegExp(`${10 - wrongCount} van de 10`));
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.navigate', { url: pathToFileURL(join(__dirname, '..', 'index.html')).href });
    await waitFor("document.readyState === 'complete' && document.querySelectorAll('.mission').length === 5");
    const tableSets = [[2, 3, 4], [5, 10], [6, 7], [8, 9], [6, 7, 8, 9, 10]];
    for (let i = 0; i < tableSets.length; i++) {
      await evaluate(`document.querySelectorAll('.mission')[${i}].click()`);
      const generated = await evaluate("questions.map(item => [item.table, item.multiplier, item.answer])");
      assert.equal(generated.length, 10);
      assert.equal(new Set(generated.map(item => `${item[0]}-${item[1]}`)).size, 10);
      assert.ok(generated.every(([table, multiplier, answer]) =>
        tableSets[i].includes(table) && multiplier >= 1 && multiplier <= 10 && answer === table * multiplier));
      assert.equal(await evaluate("document.querySelectorAll('.mission[aria-pressed=true]').length"), 1);
    }

    await evaluate(`(() => {
      const button = [...answers.children].find(item => Number(item.textContent) === questions[current].answer);
      button.focus();
      button.click();
      tableChoice.focus();
    })()`);
    await waitFor("questionNumber.textContent === 'Som 2 van 10'");
    assert.equal(await evaluate("document.activeElement === tableChoice"), true);
    await evaluate("[...answers.children].find(button => Number(button.textContent) === questions[current].answer).click(); document.querySelectorAll('.mission')[1].click()");
    await delay(1700);
    assert.equal(await evaluate("missionTitle.textContent"), 'Ballonnenbrigade');
    assert.equal(await evaluate("questionNumber.textContent"), 'Som 1 van 10');
    assert.equal(await evaluate("progressLabel.textContent"), '0 / 10');

    await evaluate("localStorage.setItem('bestTimes', JSON.stringify({1: 45})); document.querySelector('.mission').click()");
    await playRound(4);
    assert.equal(await evaluate("resultStars.getAttribute('aria-label')"), '1 van de 3 sterren verdiend');
    assert.match(await evaluate("reviewText.textContent"), /Nog eens bekijken/);
    await evaluate("againButton.click()");
    await playRound(3);
    assert.equal(await evaluate("resultStars.getAttribute('aria-label')"), '2 van de 3 sterren verdiend');
    await evaluate("againButton.click()");
    await playRound(1);
    assert.equal(await evaluate("resultStars.getAttribute('aria-label')"), '3 van de 3 sterren verdiend');
    assert.match(await evaluate("document.querySelector('.mission-badge').textContent"), /3\/3/);
    await evaluate("againButton.click()");
    await playRound(4);
    assert.match(await evaluate("document.querySelector('.mission-badge').textContent"), /3\/3/);
    await evaluate("nextMissionButton.click()");
    assert.equal(await evaluate("missionTitle.textContent"), 'Ballonnenbrigade');

    for (const invalid of ['', '1', '11', '2.5']) {
      await evaluate(`tableChoice.value = ${JSON.stringify(invalid)}; tableForm.requestSubmit()`);
      assert.match(await evaluate("tableError.textContent"), /heel getal/);
      assert.equal(await evaluate("missionTitle.textContent"), 'Ballonnenbrigade');
    }
    await evaluate("tableChoice.value = '7'; tableForm.requestSubmit()");
    assert.equal(await evaluate("missionTitle.textContent"), 'De tafel van 7');
    assert.deepEqual(await evaluate("questions.map(item => item.multiplier).sort((a, b) => a - b)"),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal(await evaluate("questions.every(item => item.table === 7)"), true);
    await playRound(0);
    assert.match(await evaluate("tableBest.textContent"), /3 van de 3 sterren/);

    await evaluate("location.reload()");
    await waitFor("document.readyState === 'complete' && document.querySelectorAll('.mission').length === 5");
    assert.match(await evaluate("document.querySelector('.mission-badge').textContent"), /3\/3/);
    assert.equal(await evaluate("JSON.parse(localStorage.getItem('bestTimes'))[1]"), 45);
    await evaluate("tableChoice.value = '7'; tableChoice.dispatchEvent(new Event('input'))");
    assert.match(await evaluate("tableBest.textContent"), /3 van de 3 sterren/);

    for (const width of [390, 320]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
      assert.equal(await evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth"), true);
      assert.equal(await evaluate("[...answers.children].every(button => button.getBoundingClientRect().width >= 44)"), true);
    }

    await evaluate("localStorage.setItem('louise_rekenreis_progress_v1', '{broken'); location.reload()");
    await waitFor("document.readyState === 'complete' && !document.getElementById('storageMessage').hidden");
    assert.match(await evaluate("storageMessage.textContent"), /voortgang kon niet worden geladen/i);
    await playRound(0);
    assert.equal(await evaluate("localStorage.getItem('louise_rekenreis_progress_v1')"), '{broken');
    assert.deepEqual(exceptions, []);
    console.log('Rekenreis: missies, tafels, hints, antwoorden, sterren, opslag en mobiel geslaagd.');
  } finally {
    if (ws) ws.close();
    if (chrome.exitCode === null && chrome.signalCode === null && !spawnError) {
      chrome.kill('SIGTERM');
      await new Promise(resolve => chrome.once('exit', resolve));
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
